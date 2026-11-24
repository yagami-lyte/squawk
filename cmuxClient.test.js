const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseStatus,
  parseMenuOptions,
  formatScrollback,
  listTerminalSurfaces,
  resolveSurfaceId,
  WorkspaceNotFoundError,
  NoTerminalSurfaceError,
} = require('./cmuxClient');

test('parseStatus: no entries means idle', () => {
  assert.equal(parseStatus('No status entries'), 'idle');
});

test('parseStatus: running', () => {
  assert.equal(
    parseStatus('claude_code=Running icon=bolt.fill color=#4C8DFF'),
    'running'
  );
});

test('parseStatus: needs input', () => {
  assert.equal(
    parseStatus('claude_code=Needs input icon=bell.fill color=#4C8DFF'),
    'needs-input'
  );
});

test('parseMenuOptions: finds a numbered approval prompt and marks the cursor default', () => {
  const text = [
    ' Tool use',
    '',
    '   Atlassian — Get spaces Tool: (MCP)',
    '',
    ' Your organization requires approval for this tool',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel · Tab to amend',
  ].join('\n');
  assert.deepEqual(parseMenuOptions(text), [
    { number: '1', label: 'Yes', isDefault: true },
    { number: '2', label: 'No', isDefault: false },
  ]);
});

test('parseMenuOptions: returns nothing for plain conversation text', () => {
  const text = [
    '⏺ Passed cleanly. Running it once more to make sure it is stable.',
    '',
    '  Ran 1 shell command',
    '',
    '❯ ',
  ].join('\n');
  assert.deepEqual(parseMenuOptions(text), []);
});

test('parseMenuOptions: ignores a single numbered line (not a menu)', () => {
  const text = ['Some notes:', '1. Just one point here, no real menu', '❯ '].join('\n');
  assert.deepEqual(parseMenuOptions(text), []);
});

test('formatScrollback: strips trailing chrome (rule, empty prompt, status footer)', () => {
  const text = [
    '⏺ Fully restored — you are back on PLATO-12451 with your original WIP intact.',
    '',
    '✻ Baked for 45s · done 10:46 AM',
    '',
    '※ recap: Fixed a report-service bug. (disable recaps in /config)',
    '',
    '──────────────────────────────────────────── [BUG] report size too larger ─',
    '❯',
    '────────────────────────────────────────────────────────────────',
    '  report-service | Plato2.0/bootstrap | Sonnet 5(high) | ctx:61% | 5h:8%',
    '  ▶▶ auto mode on (shift+tab to cycle) · ← 2 agents',
  ].join('\n');

  assert.deepEqual(formatScrollback(text), [
    { type: 'action', text: '⏺ Fully restored — you are back on PLATO-12451 with your original WIP intact.' },
    { type: 'blank', text: '' },
    { type: 'status', text: '✻ Baked for 45s · done 10:46 AM' },
    { type: 'blank', text: '' },
    { type: 'recap', text: '※ recap: Fixed a report-service bug. (disable recaps in /config)' },
  ]);
});

test('formatScrollback: keeps a historical submitted prompt line, only strips the live empty one', () => {
  const text = ['❯ echo squawk-uuid-fix-test', '', '⏺ squawk-uuid-fix-test', '❯ '].join('\n');
  assert.deepEqual(formatScrollback(text), [
    { type: 'prompt', text: '❯ echo squawk-uuid-fix-test' },
    { type: 'blank', text: '' },
    { type: 'action', text: '⏺ squawk-uuid-fix-test' },
  ]);
});

test('formatScrollback: recognizes other spinner glyphs beyond the original three', () => {
  const text = ['⏺ squawk-uuid-fix-test', '', '✽ Kneading… (4m 0s · ↓ 16.6k tokens)'].join('\n');
  assert.deepEqual(formatScrollback(text), [
    { type: 'action', text: '⏺ squawk-uuid-fix-test' },
    { type: 'blank', text: '' },
    { type: 'status', text: '✽ Kneading… (4m 0s · ↓ 16.6k tokens)' },
  ]);
});

test('formatScrollback: strips a truncated status bar even without a literal ctx: match', () => {
  const text = [
    '⏺ squawk-uuid-fix-test',
    '❯ can you draft the inspection field keep/drop table too',
    '',
    '  understanding-boris-transcripts | Plato2.0/bootstrap | So…',
  ].join('\n');
  assert.deepEqual(formatScrollback(text), [
    { type: 'action', text: '⏺ squawk-uuid-fix-test' },
    { type: 'prompt', text: '❯ can you draft the inspection field keep/drop table too' },
  ]);
});

test('formatScrollback: cuts at the second-to-last rule regardless of unknown footer hint lines', () => {
  const text = [
    '  Say go on writing #4 and #5 as Q4/Q5 pages whenever you\'re ready.',
    '',
    '✻ Brewed for 2m 12s · done 12:40 PM',
    '',
    '❯ perfect any other things aprat from these open items i can ask temam to think about',
    '',
    '✽ Blanching… (38s · thinking some more with high effort)',
    '  ⎿ Tip: Run /team-onboarding to turn your Claude usage into an onboarding guide',
    '                                          ✔ Update installed · Restart to update',
    '──────────────────────────────────────────────────────────────────── Reskin CAD ─',
    '❯ ',
    '────────────────────────────────────────────────────────────────────────────────',
    '  confluence | Plato2.0/bootstrap | Sonnet 5(high) | ctx:71% | 5h:16% | 12:40:29',
    '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents',
    '  ⧉  cad-arch-artifact',
  ].join('\n');

  const result = formatScrollback(text);
  assert.equal(result.length, 9);
  assert.equal(result[result.length - 1].type, 'status');
  assert.match(result[result.length - 1].text, /Update installed/);
  assert.ok(!result.some((l) => l.text.includes('cad-arch-artifact')));
  assert.ok(!result.some((l) => l.text.includes('ctx:71%')));
});

function fixtureTree(paneOverrides) {
  return {
    windows: [
      {
        id: 'window-1',
        workspaces: [
          {
            id: 'workspace-1',
            panes: [
              {
                id: 'pane-1',
                active: true,
                selected_surface_id: 'surface-32',
                surfaces: [
                  { id: 'surface-25', type: 'terminal', title: 'React Spike' },
                  { id: 'surface-3', type: 'terminal', title: 'Reskin Parent' },
                  { id: 'surface-32', type: 'terminal', title: 'Reskin CAD' },
                  { id: 'surface-17', type: 'terminal', title: 'shell' },
                ],
                ...paneOverrides,
              },
            ],
          },
        ],
      },
    ],
  };
}

test('listTerminalSurfaces: lists every terminal tab and marks the focused one', () => {
  const result = listTerminalSurfaces(fixtureTree(), 'workspace-1');
  assert.equal(result.focusedSurfaceId, 'surface-32');
  assert.deepEqual(result.tabs, [
    { id: 'surface-25', title: 'React Spike', isFocused: false },
    { id: 'surface-3', title: 'Reskin Parent', isFocused: false },
    { id: 'surface-32', title: 'Reskin CAD', isFocused: true },
    { id: 'surface-17', title: 'shell', isFocused: false },
  ]);
});

test('listTerminalSurfaces: excludes non-terminal surfaces and falls back to the first terminal when nothing is selected', () => {
  const tree = fixtureTree({
    selected_surface_id: 'surface-99',
    surfaces: [
      { id: 'surface-99', type: 'markdown', title: 'README preview' },
      { id: 'surface-25', type: 'terminal', title: 'React Spike' },
      { id: 'surface-3', type: 'terminal', title: 'Reskin Parent' },
    ],
  });
  const result = listTerminalSurfaces(tree, 'workspace-1');
  assert.equal(result.focusedSurfaceId, 'surface-25');
  assert.deepEqual(result.tabs, [
    { id: 'surface-25', title: 'React Spike', isFocused: true },
    { id: 'surface-3', title: 'Reskin Parent', isFocused: false },
  ]);
});

test('listTerminalSurfaces: throws when the workspace does not exist', () => {
  assert.throws(
    () => listTerminalSurfaces(fixtureTree(), 'workspace-999'),
    WorkspaceNotFoundError
  );
});

test('listTerminalSurfaces: throws when no surface in the pane is a terminal', () => {
  const tree = fixtureTree({
    selected_surface_id: 'surface-99',
    surfaces: [{ id: 'surface-99', type: 'markdown', title: 'README preview' }],
  });
  assert.throws(
    () => listTerminalSurfaces(tree, 'workspace-1'),
    NoTerminalSurfaceError
  );
});

test('resolveSurfaceId: uses the requested surface when it is a valid tab', () => {
  const tabs = [{ id: 'a' }, { id: 'b' }];
  assert.equal(resolveSurfaceId(tabs, 'b', 'a'), 'b');
});

test('resolveSurfaceId: falls back to the focused surface when the request is invalid or absent', () => {
  const tabs = [{ id: 'a' }, { id: 'b' }];
  assert.equal(resolveSurfaceId(tabs, 'not-a-real-tab', 'a'), 'a');
  assert.equal(resolveSurfaceId(tabs, null, 'a'), 'a');
});
