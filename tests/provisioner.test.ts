import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatgptProjectSite } from '../src/adapters/chatgpt/create-project.js';
import { claudeProjectSite, coordinatorSwitchRef, surveySkipRef, useStandardProject } from '../src/adapters/claude/create-project.js';
import { MAX_PROJECT_NAME_LENGTH, normalizeProjectName, pageShowsName, parseProjectDialog, type PageNames } from '../src/adapters/browseros/project-dialog.js';
import { provision, type ProvisioningPage, type ProvisioningTiming } from '../src/adapters/browseros/provisioner.js';

/** Claude's dialog once the project coordinator is off: a form, with cancel before and submit last (labels are Vietnamese here on purpose). */
const claudeDialog = (value: string, disabled = false): string => `- main
  - button "Dự án mới" [ref=e9]
- dialog "Dự án mới"
  - heading "Dự án mới" [level=2]
  - button "Đóng" [ref=e139]
  - form
    - LabelText
    - textbox "Tên" [ref=e140]${value ? `: ${JSON.stringify(value)}` : ''}
    - textbox "Bạn muốn làm gì? (không bắt buộc)" [ref=e141]
    - group "Ngữ cảnh"
      - button "Thêm ngữ cảnh" [ref=e142]
    - switch "Điều phối viên dự án" [ref=e144]
    - button "Hủy" [ref=e145]
    - button "Tạo dự án"${disabled ? ' [disabled]' : ''} [ref=e146]
- status
- button "Sau hộp thoại" [ref=e200]`;

/** Claude's dialog while the project coordinator is on: no form, and its submit stays disabled. */
const claudeCoordinator = `- dialog "Dự án mới"
  - heading "Dự án mới" [level=2]
  - button "Đóng" [ref=e112]
  - textbox "Tên" [ref=e114]
  - textbox "Bạn muốn làm gì? (không bắt buộc)" [ref=e115]
  - switch "Điều phối viên dự án" [ref=e118]
  - button "Hủy" [ref=e119]
  - button "Tạo dự án" [disabled] [ref=e120]`;

const claudeSurvey = `- dialog "Vì sao bạn chọn không dùng điều phối viên dự án?"
  - heading "Vì sao bạn chọn không dùng điều phối viên dự án?" [level=2]
  - button "Đóng" [ref=e121]
  - form
    - group "Vì sao"
      - checkbox "Lý do khác" [ref=e126]
    - textbox "Ý kiến phản hồi (không bắt buộc)" [ref=e136]
    - button "Bỏ qua" [ref=e137]
    - button "Tiếp tục" [disabled] [ref=e138]`;

/** ChatGPT's dialog as read live: its close button comes after the form, and its submit is last inside it. */
const chatgptDialog = (value: string): string => `- dialog "Create project"
  - form
    - banner
      - heading "Create project" [level=2]
    - button "Change icon and color for New project" [collapsed] [ref=e213]
    - textbox "Project name" [ref=e214]${value ? `: ${JSON.stringify(value)}` : ''}
    - contentinfo
      - button "Default memory" [collapsed] [ref=e215]
      - button "Create project" [ref=e216]
  - button "Close dialog" [ref=e217]`;

test('names keep spaces and unicode, collapse whitespace, and refuse empty, control and over-long input', () => {
  assert.deepEqual(normalizeProjectName('  Dự   án\u00a0mới 日本  '), { ok: true, value: 'Dự án mới 日本' });
  assert.deepEqual(normalizeProjectName('e\u0301'), { ok: true, value: '\u00e9' });
  assert.equal(normalizeProjectName(' \n ').ok, false);
  assert.equal(normalizeProjectName('a\u0000b').ok, false);
  assert.equal(normalizeProjectName('a\u202eb\u0085c').ok, false);
  assert.equal(normalizeProjectName('x'.repeat(MAX_PROJECT_NAME_LENGTH)).ok, true);
  assert.equal(normalizeProjectName('x'.repeat(MAX_PROJECT_NAME_LENGTH + 1)).ok, false);
  assert.equal(normalizeProjectName('😀'.repeat(MAX_PROJECT_NAME_LENGTH)).ok, true);
});

test('the form is found by position inside the dialog, whatever language its labels are in', () => {
  assert.deepEqual(parseProjectDialog(claudeDialog('')), { nameRef: 'e140', value: '', submitRef: 'e146', submitDisabled: false });
  assert.deepEqual(parseProjectDialog(claudeDialog('thử  nghiệm "x" 日本')), { nameRef: 'e140', value: 'thử  nghiệm "x" 日本', submitRef: 'e146', submitDisabled: false });
  assert.deepEqual(parseProjectDialog(chatgptDialog('')), { nameRef: 'e214', value: '', submitRef: 'e216', submitDisabled: false });
  assert.equal(parseProjectDialog(chatgptDialog('Dự án 日本'))?.value, 'Dự án 日本');
  assert.equal(parseProjectDialog(claudeDialog('x', true))?.submitDisabled, true);
  assert.equal(parseProjectDialog(claudeCoordinator), null);
  assert.equal(parseProjectDialog(claudeSurvey), null);
  assert.equal(parseProjectDialog('- main\n  - button "New project" [ref=e1]'), null);
});

test('the coordinator switch and the survey skip button are found by place, and nothing is answered', () => {
  assert.equal(coordinatorSwitchRef(claudeCoordinator), 'e118');
  assert.equal(coordinatorSwitchRef(claudeDialog('')), null);
  assert.equal(coordinatorSwitchRef(claudeSurvey), null);
  assert.equal(surveySkipRef(claudeSurvey), 'e137');
  assert.equal(surveySkipRef(claudeCoordinator), null);
  assert.equal(surveySkipRef(claudeSurvey.replace('[disabled] ', '')), null);
});

test('turning the coordinator off clicks its switch once, then skips the survey once, and stops at the form', async () => {
  const states = [claudeCoordinator, claudeCoordinator, `${claudeCoordinator}\n${claudeSurvey}`, `${claudeSurvey}\n${claudeDialog('')}`, claudeDialog('')];
  const clicks: string[] = [];
  let read = 0;
  const page: ProvisioningPage = {
    openDialog: async () => null,
    snapshot: async () => states[Math.min(read++, states.length - 1)] ?? '',
    fill: async () => '',
    click: async ref => { clicks.push(ref); },
    observe: async () => { throw new Error('unused'); },
  };
  assert.equal(await useStandardProject(page, 5000), null);
  assert.deepEqual(clicks, ['e118', 'e137']);
  const stuck: ProvisioningPage = { ...page, snapshot: async () => claudeCoordinator, click: async ref => { clicks.push(ref); } };
  clicks.length = 0;
  assert.match(await useStandardProject(stuck, 600) ?? '', /did not open/);
  assert.deepEqual(clicks, ['e118']);
});

test('a project page is recognised by its heading or its title without the site name', () => {
  const page = (title: string, headings: string[]): PageNames => ({ url: 'https://claude.ai/project/x', title, headings });
  assert.equal(pageShowsName(page('ChatGPT - warelay-test-1', []), 'warelay-test-1', 'ChatGPT'), true);
  assert.equal(pageShowsName(page('Dự án mới - Claude', []), 'Dự án mới', 'Claude'), true);
  assert.equal(pageShowsName(page('Claude', ['  Dự   án\n mới ']), 'Dự án mới', 'Claude'), true);
  assert.equal(pageShowsName(page('ChatGPT - warelay-test-10', ['warelay-test-10']), 'warelay-test-1', 'ChatGPT'), false);
});

test('only project pages yield a reference, in the form each assistant stores', () => {
  const id = '6b11273ff4e481918b104ea656f11144';
  assert.equal(chatgptProjectSite.projectRef(`https://chatgpt.com/g/g-p-${id}/project`), `https://chatgpt.com/g/g-p-${id}`);
  assert.equal(chatgptProjectSite.projectRef(`https://chatgpt.com/g/g-p-${id.toUpperCase()}-some-slug/project?x=1`), `https://chatgpt.com/g/g-p-${id}`);
  assert.equal(chatgptProjectSite.projectRef('https://chatgpt.com/'), null);
  assert.equal(chatgptProjectSite.projectRef(`https://chatgpt.com/g/g-p-${id}/c/abc`), null);
  assert.equal(claudeProjectSite.projectRef('https://claude.ai/project/0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0'), 'https://claude.ai/project/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0');
  assert.equal(claudeProjectSite.projectRef('https://claude.ai/projects'), null);
  assert.equal(claudeProjectSite.projectRef('https://example.com/project/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'), null);
});

const timing: ProvisioningTiming = { formMs: 50, confirmMs: 50, pollMs: 1 };
const projectUrl = 'https://claude.ai/project/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';

interface Script { clicks: string[]; page: ProvisioningPage }
function scripted(options: { accepts?: boolean; clickFails?: boolean; landing?: PageNames | null; blocked?: string | null }): Script {
  const clicks: string[] = [];
  let typed = '';
  const page: ProvisioningPage = {
    openDialog: async () => options.blocked ?? null,
    snapshot: async () => claudeDialog(''),
    fill: async (_ref, value) => { typed = value; return claudeDialog(options.accepts === false ? '' : value); },
    click: async ref => { clicks.push(ref); if (options.clickFails) throw new Error('lost'); },
    observe: async () => options.landing === undefined ? { url: projectUrl, title: `${typed} - Claude`, headings: [typed] } : options.landing ?? Promise.reject(new Error('navigating')),
  };
  return { clicks, page };
}

test('a confirmed creation returns the canonical reference after exactly one submit', async () => {
  const { clicks, page } = scripted({});
  assert.deepEqual(await provision(claudeProjectSite, page, ' Dự   án  日本 ', timing), { ok: true, value: projectUrl });
  assert.deepEqual(clicks, ['e146']);
});

test('nothing is submitted when the page is blocked, refuses the name, or the name is invalid', async () => {
  for (const [options, requested] of [[{ blocked: 'Claude is signed out.' }, 'x'], [{ accepts: false }, 'x'], [{}, '  ']] as const) {
    const { clicks, page } = scripted(options);
    const outcome = await provision(claudeProjectSite, page, requested, timing);
    assert.equal(outcome.ok, false);
    assert.deepEqual(clicks, []);
  }
});

test('an unconfirmed creation is reported as possibly created and the submit is never repeated', async () => {
  for (const options of [{ landing: null }, { landing: { url: 'https://claude.ai/projects', title: 'Claude', headings: [] } }, { clickFails: true, landing: null }]) {
    const { clicks, page } = scripted(options);
    const outcome = await provision(claudeProjectSite, page, 'Alpha', timing);
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /check Claude before trying again/);
    assert.equal(clicks.length, 1);
  }
});

test('a project page with another name is not accepted', async () => {
  const { clicks, page } = scripted({ landing: { url: projectUrl, title: 'Beta - Claude', headings: ['Beta'] } });
  const outcome = await provision(claudeProjectSite, page, 'Alpha', timing);
  assert.equal(outcome.ok, false);
  assert.equal(clicks.length, 1);
});
