// A tiny fake DOM for running the real public/app.js in Node tests (no real browser, no
// dependencies). It parses every element that has an id from the page's HTML and gives it
// just the DOM API app.js touches at load and during a run. It is a test stand-in only.

type Listener = (event: FakeEvent) => unknown;

/** The event object handed to listeners. */
export interface FakeEvent {
  type: string;
  key?: string;
  target: FakeElement | null;
  defaultPrevented: boolean;
  preventDefault(): void;
}

/** Makes an event of the given type (with optional extra fields such as key). */
export function makeEvent(type: string, extra: { key?: string } = {}): FakeEvent {
  const event: FakeEvent = {
    type,
    target: null,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    ...extra,
  };
  return event;
}

const BOOLEAN_ATTRS = new Set(['checked', 'hidden', 'disabled']);

/** A detached or parsed element with the subset of the DOM API app.js uses. */
export class FakeElement {
  tagName: string;
  id = '';
  value = '';
  hidden = false;
  disabled = false;
  files: unknown[] | null = null;
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  attributes: Map<string, string> = new Map();
  listeners: Map<string, Listener[]> = new Map();
  /** Set by the owning document so radios of one name can uncheck each other. */
  owner: FakeDocument | null = null;
  // Properties app.js may set on created elements (option, button, a).
  type = '';
  className = '';
  href = '';
  download = '';
  focused = false;
  clicked = 0;
  private checkedValue = false;
  private text = '';
  private html = '';

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get checked(): boolean {
    return this.checkedValue;
  }

  /** Checking a radio unchecks the other radios with the same name, like a browser. */
  set checked(on: boolean) {
    this.checkedValue = Boolean(on);
    const name = this.attributes.get('name');
    if (on && this.attributes.get('type') === 'radio' && name && this.owner) {
      for (const other of this.owner.all()) {
        if (other !== this && other.attributes.get('type') === 'radio' && other.attributes.get('name') === name) {
          other.checkedValue = false;
        }
      }
    }
  }

  get textContent(): string {
    if (this.children.length > 0) return this.text + this.children.map((c) => c.textContent).join('');
    return this.text;
  }

  set textContent(s: string) {
    this.children = [];
    this.html = '';
    this.text = String(s ?? '');
  }

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(s: string) {
    this.children = [];
    this.text = '';
    this.html = String(s ?? '');
  }

  get lastElementChild(): FakeElement | null {
    return this.children.length > 0 ? this.children[this.children.length - 1] : null;
  }

  classList = {
    owner: this as FakeElement,
    list(): string[] {
      return this.owner.className.split(/\s+/).filter((c) => c !== '');
    },
    add(...names: string[]) {
      const set = new Set(this.list());
      for (const n of names) set.add(n);
      this.owner.className = [...set].join(' ');
    },
    remove(...names: string[]) {
      this.owner.className = this.list().filter((c) => !names.includes(c)).join(' ');
    },
    toggle(name: string, force?: boolean): boolean {
      const on = force ?? !this.contains(name);
      if (on) this.add(name);
      else this.remove(name);
      return on;
    },
    contains(name: string): boolean {
      return this.list().includes(name);
    },
  };

  append(...nodes: FakeElement[]): void {
    for (const n of nodes) {
      if (n.parent) n.remove();
      n.parent = this;
      this.children.push(n);
    }
  }

  appendChild(node: FakeElement): FakeElement {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [];
    this.text = '';
    this.html = '';
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) as string) : null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }

  /** Calls every listener of event.type in order; returns false when one prevented the default. */
  dispatchEvent(event: FakeEvent): boolean {
    // A preset target stands in for a click that bubbled up from a child (delegated handlers).
    if (event.target === null) event.target = this;
    for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn(event);
    return !event.defaultPrevented;
  }

  focus(): void {
    this.focused = true;
  }

  click(): void {
    this.clicked += 1;
    this.dispatchEvent(makeEvent('click'));
  }

  /** This element or its nearest parent matching a '[name="value"]' selector (the only form supported). */
  closest(selector: string): FakeElement | null {
    const m = /^\[([^\]=\s]+)="([^"]*)"\]$/.exec(selector);
    if (!m) return null;
    for (let el: FakeElement | null = this; el; el = el.parent) {
      if (el.getAttribute(m[1]) === m[2]) return el;
    }
    return null;
  }

  querySelector(): FakeElement | null {
    return null;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }
}

/** The fake document: getElementById over the parsed elements, createElement and body. */
export class FakeDocument {
  body: FakeElement;
  private byId: Map<string, FakeElement>;

  constructor(byId: Map<string, FakeElement>) {
    this.byId = byId;
    this.body = new FakeElement('body');
    this.body.owner = this;
  }

  all(): FakeElement[] {
    return [...this.byId.values()];
  }

  getElementById(id: string): FakeElement | null {
    return this.byId.get(id) ?? null;
  }

  createElement(tag: string): FakeElement {
    const el = new FakeElement(tag);
    el.owner = this;
    return el;
  }

  querySelector(): FakeElement | null {
    return null;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }
}

/** Attributes of one start tag's attribute text; boolean attributes get ''. */
function parseAttributes(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([^\s=\/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) attrs.set(m[1].toLowerCase(), m[2] ?? m[3] ?? '');
  return attrs;
}

/** data-foo-bar → fooBar, like element.dataset. */
function datasetKey(attr: string): string {
  return attr.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

/**
 * Parses every element with an id out of html and returns the fake document and helpers:
 * elements(id) gets one (throws when missing), click(id) dispatches a click, and change(id)
 * checks a radio or checkbox (radios of one name uncheck each other) and dispatches change.
 */
export function createFakeDom(html: string) {
  const byId = new Map<string, FakeElement>();
  const tag = /<([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*)?>/g;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(html)) !== null) {
    const attrs = parseAttributes(m[2] ?? '');
    const id = attrs.get('id');
    if (!id) continue;
    const el = new FakeElement(m[1]);
    el.id = id;
    for (const [name, value] of attrs) {
      el.attributes.set(name, value);
      if (name.startsWith('data-')) el.dataset[datasetKey(name)] = value;
    }
    el.type = attrs.get('type') ?? '';
    el.className = attrs.get('class') ?? '';
    el.value = attrs.get('value') ?? '';
    for (const b of BOOLEAN_ATTRS) {
      if (attrs.has(b)) (el as unknown as Record<string, boolean>)[b] = true;
    }
    if (el.tagName === 'INPUT' && el.type === 'file') el.files = [];
    byId.set(id, el);
  }
  const document = new FakeDocument(byId);
  for (const el of byId.values()) el.owner = document;

  const elements = (id: string): FakeElement => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`fake DOM: no element with id ${id}`);
    return el;
  };
  return {
    document,
    elements,
    click(id: string): void {
      elements(id).click();
    },
    change(id: string): void {
      const el = elements(id);
      if (el.type === 'radio' || el.type === 'checkbox') el.checked = true;
      el.dispatchEvent(makeEvent('change'));
    },
  };
}
