import type { ProjectSite } from '../browseros/provisioner.js';
import { normalizeProjectUrl } from './references.js';

const unavailable = 'ChatGPT did not show its project controls. It may be signed out in BrowserOS, or its page changed.';

/**
 * BrowserOS script that opens ChatGPT's "Create project" form from the home page sidebar: the Projects section's options menu holds "Add new project"
 * (observed live; the sidebar labels are English, and a ChatGPT in another language reports the controls as unavailable). It clicks only these two controls,
 * once each, and returns `{ reason }` instead of throwing so the caller can pass a plain sentence on.
 */
export function openCreateDialogScript(pageId: number): string {
  return `const page=browser.page(${pageId});
const home=await page.snapshot({mode:'interactive'});
const options=home.refs.find(ref=>ref.role==='button'&&/^Project sidebar options$/i.test(ref.name));
if(!options) return {reason:${JSON.stringify(unavailable)}};
await page.click(options.ref);
const menu=await page.snapshot({mode:'interactive'});
const add=menu.refs.find(ref=>(ref.role==='button'||ref.role==='menuitem')&&/^Add new project$/i.test(ref.name));
if(!add) return {reason:${JSON.stringify(unavailable)}};
await page.click(add.ref);
return {};`;
}

export const chatgptProjectSite: ProjectSite = {
  name: 'ChatGPT',
  start: 'https://chatgpt.com/',
  openDialog: openCreateDialogScript,
  projectRef(url) {
    try { return normalizeProjectUrl(url); } catch { return null; }
  },
};
