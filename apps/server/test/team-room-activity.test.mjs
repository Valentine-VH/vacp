import assert from 'node:assert/strict'
import test from 'node:test'
import { activityStatus, roomActivityFields } from '../src/team-room-activity.ts'

test('running work takes precedence over failures from another task or sibling', () => {
  for (const latestProblems of [[], [null], ['failed'], [null, 'unknown', 'expired']]) {
    assert.equal(activityStatus({ activeTask: true, latestProblems }), 'running')
  }
})

test('idle, human-only and queued work are neutral; only a current task problem is red', () => {
  for (const latestProblems of [[], [null], [null, null]]) {
    assert.equal(activityStatus({ activeTask: false, latestProblems }), null)
  }
  for (const status of ['failed', 'expired', 'unknown']) {
    assert.equal(activityStatus({ activeTask: false, latestProblems: [status] }), 'error')
    assert.equal(activityStatus({ activeTask: false, latestProblems: [null, status] }), 'error')
  }
})

test('room activity uses only linked tasks, live leases and the latest task-bearing turn', {
  skip: !process.env.VACP_TEST_DATABASE_URL,
}, async () => {
  const { default: pg } = await import('pg')
  const db = new pg.Client({ connectionString: process.env.VACP_TEST_DATABASE_URL })
  await db.connect()
  try {
    // Temporary tables shadow any persistent schema; all data dies with this connection.
    await db.query(`
      CREATE TEMP TABLE vacp_chat_messages (id int, room_id text, task_id int, sequence bigint, created_at timestamptz DEFAULT now());
      CREATE TEMP TABLE vacp_mock_nodes (id int, dsh_account_id int);
      CREATE TEMP TABLE vacp_mock_tasks (id int, node_id int, parent_task_id int, status text, team_context jsonb,
        runtime_error text, lease_until timestamptz, dispatch_until timestamptz);
      INSERT INTO vacp_mock_nodes VALUES (1,1);
      INSERT INTO vacp_chat_messages(id,room_id,task_id,sequence) VALUES
        (1,'a',10,1), (2,'a',20,2), (3,'a',NULL,3), (4,'b',NULL,1);
      INSERT INTO vacp_mock_tasks VALUES
        (10,1,NULL,'succeeded','{"roomId":"a"}','old failure',NULL,NULL),
        (20,1,NULL,'succeeded','{"roomId":"a"}',NULL,NULL,NULL),
        (30,1,NULL,'running','{"roomId":"b"}',NULL,now()+interval '1 hour',NULL);
    `)
    const check = async expected => {
      const { rows } = await db.query(`
        SELECT r.id, ${roomActivityFields} FROM (VALUES ('a'),('b')) AS r(id) ORDER BY r.id
      `)
      assert.deepEqual(rows.map(activityStatus), [expected, null])
    }
    await check(null)
    await db.query("UPDATE vacp_mock_tasks SET runtime_error='failed' WHERE id=20")
    await check('error')
    await db.query("UPDATE vacp_mock_tasks SET runtime_error=NULL,status='running',lease_until=now()+interval '1 hour' WHERE id=10")
    await check('running')
    await db.query("UPDATE vacp_mock_tasks SET status='succeeded' WHERE id=10")
    await db.query("UPDATE vacp_mock_tasks SET runtime_error=NULL,status='queued',dispatch_until=now()+interval '1 hour' WHERE id=20")
    await check(null)
    await db.query(`INSERT INTO vacp_mock_tasks VALUES (21,1,20,'running','{"roomId":"a"}',NULL,now()+interval '1 hour',NULL)`)
    await check('running')
    await db.query("UPDATE vacp_mock_tasks SET lease_until=now()-interval '1 minute' WHERE id=21")
    await check('error')
    await db.query("UPDATE vacp_mock_tasks SET status='succeeded' WHERE id=21")
    await check(null)
    await db.query("UPDATE vacp_mock_tasks SET dispatch_until=now()-interval '1 minute' WHERE id=20")
    await check('error')
  } finally {
    await db.end()
  }
})
