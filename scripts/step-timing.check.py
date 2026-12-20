#!/usr/bin/env python3
"""Check scripts/step-timing.py on a made-up run: python3 scripts/step-timing.check.py"""
import importlib.util, json, os, sqlite3

spec = importlib.util.spec_from_file_location('step_timing', os.path.join(os.path.dirname(__file__), 'step-timing.py'))
timing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(timing)

db = sqlite3.connect(':memory:')
db.execute('create table agent_runs (id text, model_id text)')
db.execute('create table agent_run_events (run_id text, seq integer, type text, payload text, created_at text)')
db.execute("insert into agent_runs values ('run-1', 'm')")
events = [
    ('usage', {'llmMs': 2000}, '10:00:00'),
    # Rejected on its card: not an action, and its 20 s wait is not tool time.
    ('tool_call', {'id': 'c1', 'name': 'act_ui'}, '10:00:00'),
    ('approval_request', {'approvalId': 'a1', 'toolCallId': 'c1'}, '10:00:00'),
    ('approval_result', {'approvalId': 'a1', 'action': 'reject'}, '10:00:20'),
    ('tool_result', {'id': 'c1', 'name': 'act_ui', 'isError': True, 'elapsedMs': 20500}, '10:00:20'),
    ('usage', {'llmMs': 1000}, '10:00:21'),
    # Approved after a minute, parked first: counted once, without the wait.
    ('tool_call', {'id': 'c2', 'name': 'act_ui'}, '10:00:30'),
    ('approval_request', {'approvalId': 'a2', 'toolCallId': 'c2'}, '10:00:30'),
    ('tool_result', {'id': 'c2', 'name': 'act_ui', 'parked': True, 'elapsedMs': 5}, '10:00:30'),
    ('approval_result', {'approvalId': 'a2', 'action': 'approve'}, '10:01:30'),
    ('tool_result', {'id': 'c2', 'name': 'act_ui', 'isError': False, 'elapsedMs': 60800}, '10:01:31'),
    ('usage', {'llmMs': 1000}, '10:01:32'),
    ('tool_call', {'id': 'c3', 'name': 'act_ui'}, '10:01:33'),
    ('tool_result', {'id': 'c3', 'name': 'act_ui', 'isError': False, 'elapsedMs': 500}, '10:01:33'),
]
for seq, (kind, payload, at) in enumerate(events):
    db.execute('insert into agent_run_events values (?,?,?,?,?)', ('run-1', seq, kind, json.dumps(payload), '2026-12-18 ' + at))

r = timing.run(db, 'run-1')
assert abs(r['first'] - 3.5) < 1e-6, r          # 2 + 1 model, 0.5 s of the rejected call's own time
assert r['rounds'] == 2, r
assert [round(g, 3) for g in r['gaps']] == [1.8], r   # 0.8 s tool (60.8 - 60 waiting) + 1 s model
assert r['before'] == ['act_ui (not run)'], r
assert abs(r['total'] - 5.8) < 1e-6, r            # 4 s model + 0.5 + 0.8 + 0.5 s tools, no waiting
assert r['actions'] == 2 and r['run'] == 'run-1', r
print('PASS step timing: rejected calls are not actions, approval waits and parked results are not tool time, total excludes waits')
