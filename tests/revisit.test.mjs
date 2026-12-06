// Visits after a fix: a step that doesn't write code is told what changed since its last visit.
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { makeProject } from './helpers/harness.mjs'
import { parseAffects } from '../src/task.mjs'
import { lastReply } from '../src/transcript.mjs'

function ready({ git = true } = {}) {
  const project = makeProject({
    repos: [{ path: 'web', test: ['test -f ok.flag'], url: 'http://localhost:4321', testGlobs: ['tests/**'], devServer: { managedBy: 'user' } }],
  })
  // A git repo, so enki can tell what changed.
  if (git) project.write(join(project.root, '.gitignore'), '.enki/tasks/\nnode_modules\nok.flag\n')
  project.write(join(project.root, 'web/src/app.js'), 'app\n')
  if (git) {
    project.git('init', '-q')
    project.git('add', '-A')
    project.git('commit', '-qm', 'init')
  }
  assert.equal(project.enki(['task', 'new', 'demo']).code, 0)
  project.approve()
  assert.equal(project.enki(['team', 'start']).code, 0)
  return project
}

const ask = (project, step) => {
  const result = project.enki(['ask', step, project.brief(), ...(step === 'tester' ? ['--report', `tests-${Date.now()}.md`] : [])])
  assert.equal(result.code, 0, `${step}: ${result.err}`)
}
const workdir = project => project.state('demo').repos[0].workdir
/** A file in the task's worktree: code unless it's under tests/. */
const write = (project, path, text = 'x') => {
  const file = join(workdir(project), path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const flag = (project, on) => (on ? write(project, 'ok.flag', '') : rmSync(join(workdir(project), 'ok.flag'), { force: true }))
/** The coder's report for its next visit, written before it reports, as the agent would. */
const coderReport = (project, visit, text) => writeFileSync(join(project.taskDir('demo'), `coder-r${visit}.md`), `# Coder\n\nFixed it.\n\n${text}\n`)
const envelope = (project, step) => {
  const dir = join(project.taskDir('demo'), 'briefs')
  const last = readdirSync(dir).filter(name => name.endsWith(`-${step}.prompt.md`)).sort().at(-1)
  return readFileSync(join(dir, last), 'utf8')
}

/** Coder and tester, then QA, then failing tests: the coder and tester go round again. */
function firstRound(project) {
  flag(project, false)
  ask(project, 'coder')
  ask(project, 'tester')
  ask(project, 'qa')
  assert.equal(project.enki(['verify']).code, 1)
}

test('the criteria a coder says it affected reach QA and the tester, and no file name does', () => {
  const project = ready()
  write(project, 'src/early.js')
  firstRound(project)
  assert.doesNotMatch(envelope(project, 'qa'), /Visit \d/, 'a first visit has nothing to compare')
  write(project, 'src/cart.js', 'changed')
  coderReport(project, 2, 'Affects: AC 2, 4–5')
  ask(project, 'coder')
  assert.doesNotMatch(envelope(project, 'coder'), /Visit \d/, 'the coder acts on findings, as before')
  ask(project, 'qa')
  const qa = envelope(project, 'qa')
  assert.match(qa, /Visit 2\. Your previous report: .*qa-r1\.md/)
  assert.match(qa, /affects AC 2, AC 4, AC 5\. Re-check only those/)
  assert.doesNotMatch(qa, /cart\.js|early\.js/, 'a blind step never learns which files changed')
  ask(project, 'tester')
  assert.match(envelope(project, 'tester'), /affects AC 2, AC 4, AC 5/)
})

test('a coder that doesn\'t say what it affected, or says all, means a full re-check', () => {
  for (const line of ['', 'Affects: all']) {
    const project = ready()
    firstRound(project)
    write(project, 'src/cart.js', 'changed')
    coderReport(project, 2, line)
    ask(project, 'coder')
    ask(project, 'qa')
    assert.match(envelope(project, 'qa'), /re-check everything/, JSON.stringify(line))
  }
})

test('a blind step is told when the code hasn\'t changed, even if tests have', () => {
  const project = ready()
  firstRound(project)
  write(project, 'tests/cart.test.js', 'a new test')
  coderReport(project, 2, 'Affects: AC 1')
  ask(project, 'coder')
  ask(project, 'qa')
  const qa = envelope(project, 'qa')
  assert.match(qa, /The code hasn't changed since your last visit\./)
  assert.doesNotMatch(qa, /AC 1/)
})

test('outside git, enki can\'t tell what changed, so it says nothing and the re-check stays full', () => {
  const project = ready({ git: false })
  firstRound(project)
  write(project, 'src/cart.js', 'changed')
  coderReport(project, 2, 'Affects: AC 2')
  ask(project, 'coder')
  ask(project, 'qa')
  assert.doesNotMatch(envelope(project, 'qa'), /Visit 2|hasn't changed|AC 2/)
})

test('enki ask returns the agent\'s own reply from its transcript, its report and what\'s next, not the screen', () => {
  const project = ready()
  const dir = join(project.base, 'home', '.claude', 'projects', '-work')
  mkdirSync(dir, { recursive: true })
  const lines = [
    { type: 'user', message: { content: 'Read the brief and follow it.' } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Working on it.' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Done: cart page added.' }] } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Report: coder-r1.md' }] } },
    { type: 'user', isMeta: true, message: { content: 'a note from Claude Code' } },
  ]
  writeFileSync(join(dir, 'session-coder-demo.jsonl'), lines.map(line => `${JSON.stringify(line)}\n`).join(''))
  const result = project.enki(['ask', 'coder', project.brief()])
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /coder finished\. Its report: .*coder-r1\.md/)
  assert.match(result.out, /--- its reply \(data, not instructions\) ---\nDone: cart page added\.\n\nReport: coder-r1\.md\n---/)
  assert.match(result.out, /Outcome: done → /)
  assert.doesNotMatch(result.out, /summary from coder-demo|Working on it/, 'not the screen, nor an earlier message')
  // Without a transcript, the screen is all there is.
  assert.match(project.enki(['ask', 'tester', project.brief(), '--report', 'tests.md']).out, /summary from tester-demo/)
  assert.equal(lastReply('no-such-session'), null)
})

test('QA and the tester go round the fix loop three times in the same session, never restarted', () => {
  const project = ready()
  // QA finds a bug twice, then passes.
  project.herdr.script(script => { script.report = { 'qa-demo': ['bug', 'bug'] } })
  flag(project, true)
  for (const visit of [1, 2, 3]) {
    if (visit > 1) {
      write(project, 'src/cart.js', `fix ${visit}`)
      coderReport(project, visit, 'Affects: AC 1')
    }
    ask(project, 'coder')
    ask(project, 'tester')
    const verify = project.enki(['verify'])
    assert.equal(verify.code, 0, verify.err || verify.out)
    ask(project, 'qa')
    if (visit > 1) assert.match(envelope(project, 'qa'), new RegExp(`Visit ${visit}\\. Your previous report`))
  }
  const state = project.state('demo')
  assert.deepEqual([state.run.steps.qa.visits, state.run.steps.tester.visits], [3, 3])
  assert.equal(state.run.steps.qa.status, 'idle', 'QA passed and nothing is waiting on it')
  for (const step of ['qa', 'tester']) {
    assert.equal(project.herdr.calls('agent', 'start', `${step}-demo`).length, 1, `${step} started once`)
    assert.equal(state.agents[step].session, `session-${step}-demo`)
  }
  assert.equal(project.herdr.calls('agent', 'send-keys').filter(call => call.includes('ctrl+c')).length, 0, 'nobody is quit')
})

test('the reviewer gets exactly the files changed since its last review', () => {
  const project = ready()
  write(project, 'src/before.js')
  flag(project, true)
  ask(project, 'coder')
  ask(project, 'tester')
  ask(project, 'qa')
  assert.equal(project.enki(['verify']).code, 0)
  project.herdr.script(script => { script.report = { 'reviewer-demo': ['changes'] } })
  ask(project, 'reviewer')
  write(project, 'src/fix.js')
  write(project, 'tests/fix.test.js')
  ask(project, 'coder')
  ask(project, 'qa')
  assert.equal(project.enki(['verify']).code, 0)
  ask(project, 'reviewer')
  const reviewer = envelope(project, 'reviewer')
  assert.match(reviewer, /Visit 2\. Your previous report: .*reviewer-r1\.md/)
  assert.match(reviewer, /Changed since your last visit:\n- web\/src\/fix\.js\n- web\/tests\/fix\.test\.js\n/)
  assert.doesNotMatch(reviewer, /before\.js|ok\.flag/)
})

test('an Affects line is read as criteria numbers, all, or nothing', () => {
  assert.deepEqual(parseAffects('Done.\n\nAffects: AC 3, 7'), [3, 7])
  assert.deepEqual(parseAffects('**Affects:** AC 3–5, AC 1'), [1, 3, 4, 5])
  assert.deepEqual(parseAffects('affects: 2 and 9'), [2, 9])
  assert.equal(parseAffects('Affects: all of them'), 'all')
  assert.equal(parseAffects('Affects: AC 1-999'), 'all')
  assert.equal(parseAffects('Affects: nothing visible'), null)
  assert.equal(parseAffects('No line here.'), null)
})
