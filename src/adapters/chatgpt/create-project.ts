import type { ProjectSite } from '../browseros/provisioner.js';
import { normalizeProjectUrl } from './references.js';

const unavailable = 'ChatGPT did not show its project controls. It may be signed out in BrowserOS, or its page changed.';

/**
 * BrowserOS script that opens ChatGPT's "Create project" form from the home page sidebar: "Add new project" sits beside the Projects heading, or in an older
 * layout inside that section's options menu (both observed live; the sidebar labels are English, and a ChatGPT in another language reports the controls as
 * unavailable). It clicks only these controls, once each, and returns `{ reason }` instead of throwing so the caller can pass a plain sentence on.
 */
export function openCreateDialogScript(pageId: number): string {
  return `const page=browser.page(${pageId});
const addIn=snapshot=>snapshot.refs.find(ref=>(ref.role==='button'||ref.role==='menuitem')&&/^Add new project$/i.test(ref.name));
const home=await page.snapshot({mode:'interactive'});
let add=addIn(home);
if(!add){
  const options=home.refs.find(ref=>ref.role==='button'&&/^Project sidebar options$/i.test(ref.name));
  if(!options) return {reason:${JSON.stringify(unavailable)}};
  await page.click(options.ref);
  add=addIn(await page.snapshot({mode:'interactive'}));
}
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
