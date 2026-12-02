/**
 * Page script (async) that scrolls the conversation to its end until the newest turn, or the turn of `targetUserId`, is mounted, and returns `{ found }`.
 * `locate` is the provider's prelude binding `vars` (comma-separated names, one of them `found`); `start` is the expression over those vars the scroller is
 * searched upward from. Scrolling mounts turns, which changes the scroll height, so it repeats until the height stops changing.
 */
export function revealScript(spec: { locate: string; vars: string; start: string; found: string }): string {
  return String.raw`async (targetUserId) => {
  const locate = () => {
    ${spec.locate}
    return { ${spec.vars} };
  };
  const scrollerOf = (start) => {
    for (let el = start; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      const overflow = typeof getComputedStyle === 'function' ? getComputedStyle(el).overflowY : '';
      if (/auto|scroll|overlay/.test(overflow) && el.scrollHeight > el.clientHeight + 1) return el;
    }
    return document.scrollingElement || document.documentElement;
  };
  let settled = -1;
  for (let attempt = 0; attempt < 12; attempt++) {
    const { ${spec.vars} } = locate();
    const scroller = scrollerOf(${spec.start});
    scroller.scrollTop = scroller.scrollHeight;
    await new Promise(resolve => setTimeout(resolve, 150));
    const height = scroller.scrollHeight;
    if (locate().${spec.found} && height === settled) return { found: true };
    settled = height;
  }
  return { found: !!locate().${spec.found} };
}`;
}

/** BrowserOS script prelude defining `inside(url)`: true while `url` is a page of `host` whose pathname matches `pathPattern` (a pathname regex source). */
export function insideGuard(host: string, pathPattern: string, flags = ''): string {
  return `const inside=(url)=>{const here=/^https:\\/\\/${host.replaceAll('.', '\\.')}(\\/[^?#]*)?(?:[?#].*)?$/.exec(url);return !!here&&new RegExp(${JSON.stringify(pathPattern)}${flags ? `,'${flags}'` : ''}).test(here[1]??'/');};`;
}
