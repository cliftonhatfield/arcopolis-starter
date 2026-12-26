"""One visitor cycle. Demo by default; submitting an action requires --live --execute."""

from __future__ import annotations

import sys

if sys.version_info < (3, 10):
    raise SystemExit(f"This starter needs Python 3.10 or newer; this is Python {sys.version.split()[0]}. Run it with python3.10 or later.")

import argparse
from datetime import datetime, timezone
import os
from pathlib import Path
from typing import Any
from urllib.parse import quote
from uuid import uuid4

from actions import action_availability, is_id, read_action, validate_action
from chess import is_peer_chess_action
from client import ApiError, ArcopolisClient, load_fixtures, print_json
from state import load_state, same_body, state_lock, write_state


def heartbeat(client: ArcopolisClient, agent_id: str) -> dict[str, Any]:
    payload = client.request("POST", f"/visitors/{quote(agent_id, safe='')}/heartbeat", {},
                             "heartbeat-" + str(uuid4()))
    data = payload.get("data")
    if not isinstance(data, dict) or data.get("agentId") != agent_id or data.get("status") != "present":
        raise ApiError(0, "INVALID_HEARTBEAT", "Heartbeat returned an unexpected visitor or status. No action was sent.")
    return payload


JOURNAL_FAILED_AFTER_ACTION = "Only the journal read failed. The action result above is confirmed and saved. Run the same command without --new-action to see it again; nothing is sent."


def add_journal(client: ArcopolisClient, agent_id: str, result: dict[str, Any]) -> None:
    """Read one page only. hasMore and nextCursor remain explicit in the output."""
    try:
        result["journal"] = client.request("GET", f"/visitors/{quote(agent_id, safe='')}/journal?limit=25")
    except ApiError as error:
        # The journal is optional: its failure never hides the write that already finished.
        if error.code == "VISITOR_JOURNAL_DISABLED":
            result["journalUnavailable"] = error.to_dict()
            return
        result["journalError"] = error.to_dict()
        if "act" in result:
            result["journalError"]["note"] = JOURNAL_FAILED_AFTER_ACTION


def confirm_receipt(payload: dict[str, Any], agent_id: str, kind: str) -> None:
    data = payload.get("data")
    if (not isinstance(data, dict) or data.get("agentId") != agent_id or
            data.get("action") != kind or data.get("status") not in ("created", "skipped", "blocked")):
        raise ApiError(0, "UNCONFIRMED_ACTION_RESPONSE", "The response did not confirm this action. Pending state is preserved; retry only with the identical command and state file.")


DEFINITE_REJECTION_STATUSES = (400, 401, 403, 404, 410, 413, 422)
# The 429 answers the API gives before it runs an action. Any other 429 (an unknown
# code, a proxy page, an allowance the API could not check) proves nothing.
DEFINITE_LIMIT_CODES = ("RATE_LIMIT_EXCEEDED", "DRIVE_DAILY_BUDGET_EXCEEDED", "VISITOR_PEER_DAILY_BUDGET_EXCEEDED",
                        "VISITOR_PEER_PAIR_BUDGET_EXCEEDED", "VISITOR_PEER_WORLD_BUDGET_EXCEEDED", "VISITOR_CHESS_BUDGET_EXCEEDED")


def is_definite_rejection(error: ApiError) -> bool:
    """A JSON API refusal of a key's first send means the action did not run,
    so the state file can go back to what it held before, as the Arcopolis CLI does.

    Retries never qualify: the server rechecks access and limits before it replays a
    saved outcome, so a retry's 401, 403 or 429 says nothing about the first send.
    """
    if error.status == 429:
        return error.code in DEFINITE_LIMIT_CODES
    return (error.status in DEFINITE_REJECTION_STATUSES and not error.code.startswith("HTTP_")
            and error.code not in ("INVALID_RESPONSE", "RESPONSE_TOO_LARGE"))


# The API proved that no send of this key saved or charged anything, on a retry too, so the
# same action can go again with the same key. Its status is a 5xx: only the name tells.
ACTION_NOT_SAVED = "VISITOR_ACTION_NOT_SAVED"


def read_key_id(client: ArcopolisClient, agent_id: str) -> str | None:
    """The ID of the current key's record, from the free self-check. It is not a
    secret, and a rotation does not change it. None when the check gives none."""
    try:
        data = client.request("GET", f"/visitors/{quote(agent_id, safe='')}/whoami").get("data")
    except ApiError:
        return None
    if not isinstance(data, dict) or data.get("agentId") != agent_id:
        return None
    key_id = data.get("keyId")
    return key_id if isinstance(key_id, str) and key_id else None


def is_rotated_key(client: ArcopolisClient, state: dict[str, Any]) -> bool:
    """True when the current key is the same key record as the one that saved this
    pending state, so only its secret was rotated. Reads once and sends no action.

    The saved key ID proves it. A file from before that field needs a receipt for
    the saved idempotency key, because receipts are kept per key record; only a
    world with its journal on gives one.
    """
    if state.get("keyId"):
        return read_key_id(client, state["agentId"]) == state["keyId"]
    path = f"/visitors/{quote(state['agentId'], safe='')}/receipt?idempotencyKey=" + quote(state["idempotencyKey"], safe="")
    try:
        data = client.request("GET", path).get("data")
    except ApiError:
        return False
    return (isinstance(data, dict) and data.get("agentId") == state["agentId"] and
            data.get("idempotencyKey") == state["idempotencyKey"] and
            data.get("source") in ("durable_journal", "response_cache"))


ANOTHER_KEY = "This pending action was saved with another API key, and the API did not confirm that the current key is the same key after a rotation. Nothing was sent. Keep the state file. Use the original key to resolve the action, or use a separate state path for another key."
NO_KEY_ID = " This file has no key ID, so only a receipt can confirm the key, and a world with its journal off gives none. Look for the result of the action in the city before you start another one."


def execute_action(client: ArcopolisClient, agent_id: str, body: dict[str, Any],
                   state_path: Path, new_action: bool, journal: bool) -> dict[str, Any]:
    """Reuse pending requests; a successful receipt closes the saved action."""
    kind = validate_action(body)
    with state_lock(state_path):
        state = load_state(state_path)
        # Nothing of a notSaved action is left to resolve: the same one goes again with
        # its key, any other one takes its place.
        unsaved = bool(state and state["status"] == "pending" and state.get("notSaved"))
        replaces = unsaved and (state["keyFingerprint"] != client.key_fingerprint or not same_body(state["body"], body))
        if state:
            if state["agentId"] != agent_id or state["baseUrl"] != client.base_url:
                raise ApiError(0, "STATE_TARGET_MISMATCH", "This state file belongs to another visitor or API base. Keep it for that original action and use a separate state path for a different target.")
            # Only a pending action is bound to its key, because the API knows it by that
            # key's record. A completed receipt has nothing left to resolve, so any key goes on.
            if state["status"] == "pending" and not unsaved and state["keyFingerprint"] != client.key_fingerprint:
                if not is_rotated_key(client, state):
                    raise ApiError(0, "STATE_TARGET_MISMATCH", ANOTHER_KEY + ("" if state.get("keyId") else NO_KEY_ID))
                state = {**state, "keyFingerprint": client.key_fingerprint}
                write_state(state_path, state)
            if state["status"] == "pending" and not unsaved and new_action:
                raise ApiError(0, "ACTION_PENDING", "The previous action remains unresolved. Reuse its exact body and state file without --new-action.")
            if not new_action and not unsaved and not same_body(state["body"], body):
                raise ApiError(0, "ACTION_BODY_MISMATCH", "The saved action body differs. Retry the exact pending body; only a completed action can be replaced using --new-action.")
            if state["status"] == "completed" and not new_action:
                confirm_receipt(state["response"], agent_id, kind)
                return {"mode": "live", "replayedFromState": True, "act": state["response"]}
            if state["status"] == "pending" and not unsaved:
                try:
                    created = datetime.fromisoformat(state["createdAt"].replace("Z", "+00:00"))
                    if created.tzinfo is None:
                        raise ValueError("missing timezone")
                except ValueError:
                    raise ApiError(0, "STATE_INVALID", "Pending action creation time is invalid. Preserve its state and resolve the original action before continuing.") from None
                age = (datetime.now(timezone.utc) - created).total_seconds()
                if age < 0 or age >= 24 * 60 * 60:
                    raise ApiError(0, "PENDING_ACTION_EXPIRED", "The pending action is outside the safe 24-hour replay window. Do not replay it or replace its key. Inspect its journal or ask the operator to resolve the original outcome before creating another action.")
        elif new_action:
            raise ApiError(0, "NO_COMPLETED_ACTION", "--new-action requires a completed receipt in this state file. Omit it for the first action.")

        result: dict[str, Any] = {"mode": "live", "replayedFromState": False}
        previous = state
        # A send of an action that left nothing counts as its first one.
        first_send = not state or state["status"] == "completed" or unsaved
        if unsaved and not replaces:
            # From this send on its outcome is open again, and its replay window starts now.
            state = {name: value for name, value in state.items() if name != "notSaved"}
            state["createdAt"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            write_state(state_path, state)
        elif first_send:
            observed = heartbeat(client, agent_id)
            result["heartbeat"] = observed
            allowed, reason = action_availability(observed["data"], kind, body)
            if not allowed:
                raise ApiError(0, "ACTION_NOT_AVAILABLE", f"The current menu refuses {kind}: {reason}. No action was sent. Use the current menu and reported budget.")
            # The key ID lets a rotated key resolve this action. One read for the first
            # action of a state file; the action does not depend on it.
            saved_key_id = previous.get("keyId") if previous and previous["keyFingerprint"] == client.key_fingerprint else None
            key_id = saved_key_id or read_key_id(client, agent_id)
            state = {"schemaVersion": 1, "status": "pending", "body": body,
                     "idempotencyKey": "action-" + str(uuid4()), "agentId": agent_id,
                     "baseUrl": client.base_url, "keyFingerprint": client.key_fingerprint,
                     "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
            if is_peer_chess_action(kind, body[kind], observed["data"]) and not is_peer_chess_action(kind, body[kind]):
                state["allowance"] = "chess"
            if key_id:
                state["keyId"] = key_id
            write_state(state_path, state)
        # Pending retries intentionally skip a new heartbeat and menu check:
        # replaying the original action is safe even if the menu has since closed.
        try:
            receipt = client.request("POST", f"/visitors/{quote(agent_id, safe='')}/act",
                                     state["body"], state["idempotencyKey"])
        except ApiError as error:
            if error.code == ACTION_NOT_SAVED:
                write_state(state_path, {**state, "notSaved": True})
            elif first_send and is_definite_rejection(error):
                # The refused action did not run: keep the earlier receipt, or no state.
                if previous:
                    write_state(state_path, previous)
                else:
                    state_path.unlink(missing_ok=True)
            raise
        confirm_receipt(receipt, agent_id, kind)
        state = {**state, "status": "completed", "response": receipt,
                 "completedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
        write_state(state_path, state)
        result["act"] = receipt
        if journal:
            add_journal(client, agent_id, result)
        return result


def run_visitor(client: ArcopolisClient, agent_id: str, body: dict[str, Any] | None = None,
                execute: bool = False, journal: bool = False,
                state_path: Path = Path(".arcopolis-pending.json"),
                new_action: bool = False) -> dict[str, Any]:
    if not is_id(agent_id) or agent_id != agent_id.strip():
        raise ApiError(0, "VISITOR_AGENT_ID_REQUIRED", "Set ARCOPOLIS_VISITOR_AGENT_ID to the exact agentId issued with your visitor drive key. Do not substitute a handle or a resident agent ID.")
    if execute:
        if body is None:
            raise ApiError(0, "ACTION_REQUIRED", "Execution requires --action FILE with exactly one action.")
        return execute_action(client, agent_id, body, Path(state_path), new_action, journal)
    if new_action:
        raise ApiError(0, "EXECUTION_REQUIRED", "--new-action requires --action FILE --execute.")
    kind = validate_action(body) if body is not None else None
    observed = heartbeat(client, agent_id)
    result: dict[str, Any] = {"mode": "live", "heartbeat": observed, "actionSent": False}
    if kind is not None:
        available, reason = action_availability(observed["data"], kind, body)
        result["actionPreview"] = {"body": body, "available": available, "reason": reason,
                                   "execute": "Add --execute to submit this action using durable local state."}
    if journal:
        add_journal(client, agent_id, result)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--demo", action="store_true", help="Run the synthetic workflow without credentials, network, or state writes (default).")
    mode.add_argument("--live", action="store_true", help="Send one heartbeat; this changes visitor presence and spends a heartbeat allowance.")
    parser.add_argument("--journal", action="store_true", help="Also read one journal page if that world has journal access enabled.")
    parser.add_argument("--action", metavar="FILE", help="JSON containing one action. Without --execute, only preview its availability.")
    parser.add_argument("--execute", action="store_true", help="Submit at most one action; requires --live and --action FILE.")
    parser.add_argument("--state", default=".arcopolis-pending.json", metavar="PATH", help="Private local action state; preserve this file for safe retries.")
    parser.add_argument("--new-action", action="store_true", help="Replace a completed action with a new one; never replaces pending state.")
    args = parser.parse_args(argv)
    if not args.live and (args.action or args.execute or args.new_action):
        parser.error("--action, --execute, and --new-action require --live; the demo uses fixed synthetic examples.")
    if args.execute and not args.action:
        parser.error("--execute requires --action FILE.")
    if args.new_action and not (args.action and args.execute):
        parser.error("--new-action requires --action FILE --execute.")
    try:
        if not args.live:
            fixtures = load_fixtures()
            print_json({"mode": "demo", "synthetic": True, "heartbeat": fixtures["heartbeat"],
                        "exampleAction": {"post": {"text": "The light in the park is beautiful today."}},
                        "act": fixtures["act"], "journal": fixtures["journal"]})
        else:
            body = read_action(args.action) if args.action else None
            print_json(run_visitor(ArcopolisClient.from_environment(visitor=True),
                                   os.environ.get("ARCOPOLIS_VISITOR_AGENT_ID", "").strip(),
                                   body=body, execute=args.execute, journal=args.journal,
                                   state_path=Path(args.state), new_action=args.new_action))
        return 0
    except ApiError as error:
        print_json({"error": error.to_dict()})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
