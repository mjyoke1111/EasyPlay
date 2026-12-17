/** Minimal zero-dependency HTML DOM + CSS selector engine used by the hardened Nuvio plugin worker. */

export interface MiniNode {
  type: 'root' | 'tag' | 'text';
  tag?: string;
  attrs: Record<string, string>;
  text?: string;
  children: MiniNode[];
  parent: MiniNode | null;
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '
};

function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec, hex, named) => {
    if (dec) {
      const cp = Number(dec);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (hex) {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return HTML_ENTITIES[String(named).toLowerCase()] ?? m;
  });
}

export function parseMiniHtml(html: string): MiniNode {
  const root: MiniNode = { type: 'root', attrs: {}, children: [], parent: null };
  const stack: MiniNode[] = [root];
  const src = String(html ?? '');
  let i = 0;
  const n = src.length;
  const pushText = (t: string): void => {
    if (!t) return;
    const cur = stack[stack.length - 1];
    cur.children.push({ type: 'text', attrs: {}, text: decodeEntities(t), children: [], parent: cur });
  };
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      pushText(src.slice(i));
      break;
    }
    if (lt > i) pushText(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      const end = src.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const gt = src.indexOf('>', lt + 1);
    if (gt < 0) {
      pushText(src.slice(lt));
      break;
    }
    const rawTag = src.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;
    if (rawTag.startsWith('/')) {
      const closeTag = rawTag.slice(1).trim().toLowerCase().split(/\s/)[0];
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === closeTag) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClosing = rawTag.endsWith('/');
    const cleanTag = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const mTag = /^([a-zA-Z0-9:-]+)/.exec(cleanTag);
    if (!mTag) continue;
    const tag = mTag[1].toLowerCase();
    const attrStr = cleanTag.slice(mTag[0].length);
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z0-9_:@-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1].toLowerCase()] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
    }
    const parent = stack[stack.length - 1];
    const node: MiniNode = { type: 'tag', tag, attrs, children: [], parent };
    parent.children.push(node);
    if (!selfClosing && !VOID_TAGS.has(tag)) {
      if (tag === 'script' || tag === 'style') {
        const closeIdx = src.toLowerCase().indexOf(`</${tag}`, i);
        if (closeIdx >= 0) {
          node.children.push({ type: 'text', attrs: {}, text: src.slice(i, closeIdx), children: [], parent: node });
          const closeGt = src.indexOf('>', closeIdx);
          i = closeGt < 0 ? n : closeGt + 1;
        } else {
          node.children.push({ type: 'text', attrs: {}, text: src.slice(i), children: [], parent: node });
          i = n;
        }
      } else {
        stack.push(node);
      }
    }
  }
  return root;
}

export function nodeText(node: MiniNode): string {
  if (node.type === 'text') return node.text ?? '';
  let out = '';
  for (const c of node.children) out += nodeText(c);
  return out;
}

export function nodeOuterHtml(node: MiniNode): string {
  if (node.type === 'text') return node.text ?? '';
  const inner = node.children.map(nodeOuterHtml).join('');
  if (node.type === 'root' || !node.tag) return inner;
  const attrs = Object.entries(node.attrs).map(([k, v]) => ` ${k}="${v.replace(/"/g, '&quot;')}"`).join('');
  return VOID_TAGS.has(node.tag) ? `<${node.tag}${attrs}>` : `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}

interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: Array<{ name: string; op?: string; val?: string }>;
  pseudo?: { name: string; arg?: string };
}

function parseSimpleSelector(raw: string): SimpleSelector {
  const sel: SimpleSelector = { classes: [], attrs: [] };
  let rest = raw.trim();
  const pseudoM = /:([a-z-]+)(?:\(([^)]*)\))?$/i.exec(rest);
  if (pseudoM) {
    sel.pseudo = { name: pseudoM[1].toLowerCase(), arg: pseudoM[2]?.trim() };
    rest = rest.slice(0, pseudoM.index);
  }
  rest = rest.replace(/\[([a-zA-Z0-9_:-]+)(?:\s*([*^$|~]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_m, name, op, v1, v2, v3) => {
    sel.attrs.push({ name: String(name).toLowerCase(), op, val: v1 ?? v2 ?? v3 });
    return '';
  });
  const tagM = /^([a-zA-Z0-9*:-]+)/.exec(rest);
  if (tagM) {
    if (tagM[1] !== '*') sel.tag = tagM[1].toLowerCase();
    rest = rest.slice(tagM[0].length);
  }
  const partRe = /([#.])([a-zA-Z0-9_-]+)/g;
  let pm: RegExpExecArray | null;
  while ((pm = partRe.exec(rest)) !== null) {
    if (pm[1] === '#') sel.id = pm[2];
    else sel.classes.push(pm[2]);
  }
  return sel;
}

function matchesSimple(node: MiniNode, sel: SimpleSelector): boolean {
  if (node.type !== 'tag') return false;
  if (sel.tag && node.tag !== sel.tag) return false;
  if (sel.id && node.attrs.id !== sel.id) return false;
  if (sel.classes.length) {
    const cl = (node.attrs.class ?? '').split(/\s+/).filter(Boolean);
    for (const c of sel.classes) if (!cl.includes(c)) return false;
  }
  for (const a of sel.attrs) {
    if (!Object.prototype.hasOwnProperty.call(node.attrs, a.name)) return false;
    if (a.op && a.val !== undefined) {
      const cur = node.attrs[a.name] ?? '';
      if (a.op === '=' && cur !== a.val) return false;
      if (a.op === '*=' && !cur.includes(a.val)) return false;
      if (a.op === '^=' && !cur.startsWith(a.val)) return false;
      if (a.op === '$=' && !cur.endsWith(a.val)) return false;
      if (a.op === '~=' && !cur.split(/\s+/).includes(a.val)) return false;
      if (a.op === '|=' && cur !== a.val && !cur.startsWith(`${a.val}-`)) return false;
    }
  }
  return true;
}

function collectDescendants(node: MiniNode, out: MiniNode[]): void {
  for (const c of node.children) {
    if (c.type === 'tag') {
      out.push(c);
      collectDescendants(c, out);
    }
  }
}

function querySingleSelector(roots: MiniNode[], selector: string): MiniNode[] {
  const tokens: Array<{ combinator: ' ' | '>'; sel: SimpleSelector }> = [];
  const parts = selector.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean);
  let nextComb: ' ' | '>' = ' ';
  for (const p of parts) {
    if (p === '>') { nextComb = '>'; continue; }
    tokens.push({ combinator: nextComb, sel: parseSimpleSelector(p) });
    nextComb = ' ';
  }
  if (!tokens.length) return [];
  let current = roots;
  for (const { combinator, sel } of tokens) {
    const next: MiniNode[] = [];
    const seen = new Set<MiniNode>();
    for (const r of current) {
      const pool: MiniNode[] = [];
      if (combinator === '>') {
        for (const c of r.children) if (c.type === 'tag') pool.push(c);
      } else {
        collectDescendants(r, pool);
      }
      for (const cand of pool) {
        if (!seen.has(cand) && matchesSimple(cand, sel)) {
          seen.add(cand);
          next.push(cand);
        }
      }
    }
    if (sel.pseudo) {
      if (sel.pseudo.name === 'first') current = next.slice(0, 1);
      else if (sel.pseudo.name === 'last') current = next.length ? [next[next.length - 1]] : [];
      else if (sel.pseudo.name === 'eq') {
        const idx = Number(sel.pseudo.arg ?? -1);
        current = Number.isInteger(idx) && idx >= 0 && idx < next.length ? [next[idx]] : [];
      } else if (sel.pseudo.name === 'nth-child') {
        const n1 = Number(sel.pseudo.arg ?? 0);
        current = next.filter((el) => {
          const sibs = (el.parent?.children ?? []).filter((c) => c.type === 'tag');
          return sibs.indexOf(el) + 1 === n1;
        });
      } else {
        current = next;
      }
    } else {
      current = next;
    }
  }
  return current;
}

export function queryMiniHtml(html: string, sel?: string): Array<{ tag: string; attrs: Record<string, string>; text: string; html: string }> {
  const root = parseMiniHtml(html);
  const parts = sel ? sel.split(',').map((s) => s.trim()).filter(Boolean) : [];
  let els: MiniNode[];
  if (!sel) {
    els = [root];
  } else {
    els = [];
    const seen = new Set<MiniNode>();
    for (const p of parts) {
      for (const node of querySingleSelector([root], p)) {
        if (!seen.has(node)) {
          seen.add(node);
          els.push(node);
        }
      }
    }
  }
  return els.map((el) => ({
    tag: el.tag ?? '',
    attrs: el.attrs,
    text: nodeText(el),
    html: el.children.map(nodeOuterHtml).join('')
  }));
}
