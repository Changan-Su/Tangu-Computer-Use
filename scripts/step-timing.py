#!/usr/bin/env python3
"""How long Computer Use tasks wait before their first action, per model.

Reads Tangu's run history read-only and prints, for runs that used act_ui / jev_ui:
  - time from task start to the first acting tool call that really ran (model time +
    tool time, approval waits excluded), and the model rounds spent before it;
  - the gap between adjacent acting calls that ran;
  - the run's total time (model time + tool time, approval waits excluded);
  - all grouped by model, plus the tools called before the first action.

Usage:
  python3 scripts/step-timing.py [--since YYYY-MM-DD] [-v] [--json] DATA_DIR_OR_DB...
  python3 scripts/step-timing.py ~/.forsion-dev ~/.forsion
A directory is searched for tangu/state.db, then state.db. Nothing is written.
--json prints one object per run instead of the table (used by freefall-speed.live.mjs).

An acting call "ran" when it has a final result that is not an error and its approval
(if any) was not declined. Rejected, refused or failed calls are listed under "before".
A tool's time counts once per call (the final result, not a parked placeholder), minus
the time its approval card waited for a person.
"""
import argparse, collections, datetime, json, os, sqlite3, statistics as st, sys

ACT = {'act_ui', 'jev_ui', 'ensure_app', 'launch_browser', 'navigate_browser', 'evaluate_browser'}
CU = ACT | {'observe_ui', 'find_roots', 'search_ui', 'expand_ui', 'inspect_ui', 'read_text', 'wait_for'}


def open_db(arg):
    path = os.path.expanduser(arg)
    if os.path.isdir(path):
        for rel in ('tangu/state.db', 'state.db'):
            if os.path.isfile(os.path.join(path, rel)):
                path = os.path.join(path, rel)
                break
    if not os.path.isfile(path):
        sys.exit(f'no state.db under {arg}')
    return sqlite3.connect('file:' + path + '?mode=ro', uri=True)


def seconds(start, end):
    """Seconds between two event timestamps; 0 when either cannot be read."""
    try:
        a = datetime.datetime.fromisoformat(str(start).replace(' ', 'T').replace('Z', '+00:00'))
        b = datetime.datetime.fromisoformat(str(end).replace(' ', 'T').replace('Z', '+00:00'))
        return max(0.0, (b - a).total_seconds())
    except (TypeError, ValueError):
        return 0.0


def run(db, rid):
    """One run: net seconds and rounds before the first action, gaps between actions."""
    model = (db.execute('select model_id from agent_runs where id=?', (rid,)).fetchone() or ['?'])[0] or '(default)'
    events = []
    for kind, payload, at in db.execute('select type,payload,created_at from agent_run_events where run_id=? order by seq', (rid,)):
        try:
            p = json.loads(payload) if payload else {}
        except ValueError:
            continue
        events.append((kind, p if isinstance(p, dict) else {}, at))
    # First pass: which calls really ran, and how long each one's approval card waited.
    asked = {}; waits = collections.Counter(); declined = set(); ran = set()
    for kind, p, at in events:
        if kind == 'approval_request' and p.get('approvalId'):
            asked[p['approvalId']] = (p.get('toolCallId'), at)
        elif kind == 'approval_result' and p.get('approvalId') in asked:
            call, start = asked.pop(p['approvalId'])
            waits[call] += seconds(start, at)
            if p.get('action') not in ('approve', 'always'):
                declined.add(call)
        elif kind == 'tool_result' and not p.get('parked') and not p.get('isError'):
            ran.add(p.get('id'))
    ran -= declined
    net = 0.0; last = None; first = None; rounds = 0; before = []; gaps = []; names = set()
    timed = set(); acted = set()
    for kind, p, _at in events:
        if kind == 'usage':
            net += (p.get('llmMs') or 0) / 1000; rounds += 1
        elif kind == 'tool_result':
            cid = p.get('id')
            if p.get('parked') or cid in timed:
                continue
            timed.add(cid)
            net += max(0.0, (p.get('elapsedMs') or 0) / 1000 - waits.get(cid, 0))
        elif kind == 'tool_call':
            name = p.get('name'); names.add(name); cid = p.get('id')
            if name in ACT and cid in ran:
                if cid in acted:
                    continue
                acted.add(cid)
                if first is None:
                    first = (net, rounds)
                else:
                    gaps.append(net - last)
                last = net
            elif first is None:
                before.append(name if name not in ACT else name + ' (not run)')
    if first is None or not names & CU:
        return None
    return {'model': str(model), 'first': first[0], 'rounds': first[1], 'gaps': gaps, 'before': before, 'id': rid[:8],
            'run': rid, 'total': net, 'actions': len(acted)}


def med(values):
    return f'{st.median(values):6.1f}s' if values else '     -'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('stores', nargs='+')
    ap.add_argument('--since', default='2026-11-15')
    ap.add_argument('-v', action='store_true', help='one line per run')
    ap.add_argument('--json', action='store_true', help='one JSON object per run')
    a = ap.parse_args()
    rows = []
    for store in a.stores:
        db = open_db(store)
        ids = [r[0] for r in db.execute(
            "select distinct run_id from agent_run_events where type='tool_call' and created_at>? "
            "and (payload like '%act_ui%' or payload like '%jev_ui%')", (a.since,))]
        rows += [r for r in (run(db, rid) for rid in ids) if r]
    if a.json:
        print(json.dumps(rows))
        return
    if not rows:
        sys.exit('no Computer Use runs found')
    if a.v:
        for r in rows:
            print(f"{r['id']} {r['model'][:32]:32} first {r['first']:6.1f}s after {r['rounds']} rounds, gap {med(r['gaps'])}, total {r['total']:6.1f}s")
        print()
    by = collections.defaultdict(list)
    for r in rows:
        by[r['model']].append(r)
    print(f"{'model':40} {'runs':>4} {'to first':>9} {'rounds':>6} {'gap':>8} {'total':>8}")
    for model, rs in sorted(by.items(), key=lambda kv: -len(kv[1])):
        print(f"{model[:40]:40} {len(rs):4d} {med([r['first'] for r in rs]):>9} "
              f"{st.median([r['rounds'] for r in rs]):6.1f} {med([g for r in rs for g in r['gaps']]):>8} {med([r['total'] for r in rs]):>8}")
    print(f"{'all':40} {len(rows):4d} {med([r['first'] for r in rows]):>9} "
          f"{st.median([r['rounds'] for r in rows]):6.1f} {med([g for r in rows for g in r['gaps']]):>8} {med([r['total'] for r in rows]):>8}")
    lead = collections.Counter(' > '.join(r['before'][:4]) or '(none)' for r in rows)
    print('\nbefore the first action:')
    for seq, n in lead.most_common(6):
        print(f'  {n:3d}  {seq}')


if __name__ == '__main__':
    main()
