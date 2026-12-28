// Just enough of a browser's page for React to draw into, for tests that look at what is on screen (page.test.ts). No layout,
// no styles, no selectors: a tree with attributes and text. What a click does is asked of React itself (click below).
const HTML = 'http://www.w3.org/1999/xhtml';
export class MiniNode {
  childNodes: MiniNode[] = []; parentNode: MiniNode | null = null; ownerDocument: any; nodeType: number; nodeName: string; nodeValue: string | null = null;
  constructor(doc: any, type: number, name: string) { this.ownerDocument = doc; this.nodeType = type; this.nodeName = name; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild(): MiniNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): MiniNode | null { const xs = this.parentNode?.childNodes; return xs?.[xs.indexOf(this) + 1] ?? null; }
  get isConnected() { return true; }
  insertBefore(n: MiniNode, before: MiniNode | null) { n.parentNode?.removeChild(n); this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, n); n.parentNode = this; return n; }
  appendChild(n: MiniNode) { return this.insertBefore(n, null); }
  removeChild(n: MiniNode) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parentNode = null; return n; }
  contains(n: MiniNode | null) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  get textContent(): string { return this.nodeType === 3 ? this.nodeValue! : this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(s: string) { if (this.nodeType === 3) { this.nodeValue = s; return; } for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; if (s) this.appendChild(text(this.ownerDocument, s)); }
  get data() { return this.nodeValue; } set data(s) { this.nodeValue = s; }
  addEventListener() {} removeEventListener() {} getRootNode() { return this.ownerDocument; }
}
const text = (doc: any, s: string) => { const n = new MiniNode(doc, 3, '#text'); n.nodeValue = String(s); return n; };
export class MiniElement extends MiniNode {
  attrs = new Map<string, string>(); namespaceURI: string; tagName: string; clientHeight = 0; scrollHeight = 0; scrollTop = 0;
  style: any = { setProperty(k: string, v: string) { this[k] = v; } };
  constructor(doc: any, tag: string, ns = HTML) { super(doc, 1, tag.toUpperCase()); this.tagName = this.nodeName; this.namespaceURI = ns; }
  setAttribute(k: string, v: unknown) { this.attrs.set(k, String(v)); } removeAttribute(k: string) { this.attrs.delete(k); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; } hasAttribute(k: string) { return this.attrs.has(k); }
  set innerHTML(s: string) { this.textContent = s.replace(/<[^>]*>/g, ''); }
  get options() { return all(this).filter((e) => e.tagName === 'OPTION'); }
  focus() {} blur() {} select() {} scrollIntoView() {} showModal() {} close() {} querySelector() { return null; } querySelectorAll() { return []; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }
}
/** Gives a stand-in `document` what React asks of one. */
export function furnish(doc: any, win: any) {
  Object.assign(doc, { nodeType: 9, nodeName: '#document', defaultView: win, activeElement: null, childNodes: [],
    createElement: (tag: string) => new MiniElement(doc, tag), createElementNS: (ns: string, tag: string) => new MiniElement(doc, tag, ns), createTextNode: (s: string) => text(doc, s), createComment: (s: string) => { const n = new MiniNode(doc, 8, '#comment'); n.nodeValue = s; return n; },
    querySelector: () => null, querySelectorAll: () => [] });
  doc.documentElement = Object.assign(new MiniElement(doc, 'html'), { dataset: {} });
  doc.body = new MiniElement(doc, 'body');
  Object.assign(win, { CSS: { escape: String }, HTMLIFrameElement: class {}, HTMLElement: MiniElement, innerHeight: 800, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), ResizeObserver: class { observe() {} disconnect() {} } });
}
/** Every element under `root`, in the order of the page. */
export const all = (root: MiniNode): MiniElement[] => root.childNodes.flatMap((c) => (c instanceof MiniElement ? [c, ...all(c)] : []));
/** What a click on it does, as React has it now. A control that is off does nothing. */
export function click(el: MiniElement) {
  for (let x: any = el; x; x = x.parentNode) if (x.attrs?.has('disabled')) return;
  const props = (el as any)[Object.keys(el).find((k) => k.startsWith('__reactProps$'))!];
  props.onClick?.({ stopPropagation() {}, preventDefault() {}, target: el, currentTarget: el });
}
