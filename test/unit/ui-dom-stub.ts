// Minimal, isolated in-process DOM and browser global stub for UI unit tests.
// Scoped strictly to packages/lune-memory/test/unit UI tests; no production code is modified.

export interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
}

export function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

export class StubNode {
    parentNode: StubElement | null = null;

    remove(): void {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
    }

    get textContent(): string {
        return "";
    }

    set textContent(_value: string) {
        // Leaf nodes override as needed.
    }
}

export class StubText extends StubNode {
    data: string;

    constructor(data: string) {
        super();
        this.data = data;
    }

    override get textContent(): string {
        return this.data;
    }

    override set textContent(value: string) {
        this.data = value;
    }
}

type EventListenerFn = (event: StubEvent) => void;

export interface StubEvent {
    type: string;
    target: StubElement | null;
    currentTarget: StubElement | null;
    defaultPrevented: boolean;
    isComposing?: boolean;
    preventDefault: () => void;
    stopPropagation: () => void;
}

class StubClassList {
    private readonly el: StubElement;

    constructor(el: StubElement) {
        this.el = el;
    }

    private tokens(): string[] {
        return this.el.className
            .split(/\s+/u)
            .map((s) => s.trim())
            .filter(Boolean);
    }

    contains(token: string): boolean {
        return this.tokens().includes(token);
    }

    add(...tokens: string[]): void {
        const set = new Set(this.tokens());
        for (const token of tokens) {
            if (token) set.add(token);
        }
        this.el.className = [...set].join(" ");
    }

    remove(...tokens: string[]): void {
        const drop = new Set(tokens);
        this.el.className = this.tokens()
            .filter((t) => !drop.has(t))
            .join(" ");
    }
}

interface SimpleSelectorPart {
    tag: string | null;
    id: string | null;
    classes: string[];
    attrs: Array<{ name: string; value: string | null }>;
}

function parseSimpleSelector(part: string): SimpleSelectorPart {
    let rest = part.trim();
    let tag: string | null = null;
    let id: string | null = null;
    const classes: string[] = [];
    const attrs: Array<{ name: string; value: string | null }> = [];

    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/u);
    if (tagMatch) {
        tag = tagMatch[0].toUpperCase();
        rest = rest.slice(tagMatch[0].length);
    }

    while (rest.length > 0) {
        if (rest.startsWith("#")) {
            const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/u);
            if (!m) break;
            id = m[0];
            rest = rest.slice(1 + m[0].length);
        } else if (rest.startsWith(".")) {
            const m = rest.slice(1).match(/^[a-zA-Z0-9_-]+/u);
            if (!m) break;
            classes.push(m[0]);
            rest = rest.slice(1 + m[0].length);
        } else if (rest.startsWith("[")) {
            const closeIdx = rest.indexOf("]");
            if (closeIdx < 0) break;
            const inner = rest.slice(1, closeIdx).trim();
            const eqIdx = inner.indexOf("=");
            if (eqIdx < 0) {
                attrs.push({ name: inner, value: null });
            } else {
                const name = inner.slice(0, eqIdx).trim();
                let val = inner.slice(eqIdx + 1).trim();
                if (
                    (val.startsWith('"') && val.endsWith('"')) ||
                    (val.startsWith("'") && val.endsWith("'"))
                ) {
                    val = val.slice(1, -1);
                }
                attrs.push({ name, value: val });
            }
            rest = rest.slice(closeIdx + 1);
        } else {
            break;
        }
    }

    return { tag, id, classes, attrs };
}

function matchesSimple(el: StubElement, sel: SimpleSelectorPart): boolean {
    if (sel.tag && el.tagName !== sel.tag) return false;
    if (sel.id && el.id !== sel.id) return false;
    for (const cls of sel.classes) {
        if (!el.classList.contains(cls)) return false;
    }
    for (const attr of sel.attrs) {
        if (!el.hasAttribute(attr.name)) return false;
        if (attr.value !== null && el.getAttribute(attr.name) !== attr.value) return false;
    }
    return true;
}

interface SelectorStep {
    combinator: "descendant" | "child";
    simple: SimpleSelectorPart;
}

function parseSelectorChain(selector: string): SelectorStep[] {
    const tokens = selector
        .trim()
        .replace(/\s*>\s*/gu, " > ")
        .split(/\s+/u)
        .filter(Boolean);
    const steps: SelectorStep[] = [];
    let nextCombinator: "descendant" | "child" = "descendant";
    for (const token of tokens) {
        if (token === ">") {
            nextCombinator = "child";
            continue;
        }
        steps.push({ combinator: nextCombinator, simple: parseSimpleSelector(token) });
        nextCombinator = "descendant";
    }
    return steps;
}

function matchesChain(el: StubElement, steps: SelectorStep[]): boolean {
    if (steps.length === 0) return false;
    const last = steps[steps.length - 1];
    if (!last || !matchesSimple(el, last.simple)) return false;

    let current: StubElement | null = el;
    for (let i = steps.length - 2; i >= 0; i--) {
        const step = steps[i];
        const childStep = steps[i + 1];
        if (!step || !childStep || !current) return false;
        if (childStep.combinator === "child") {
            current = current.parentNode;
            if (!current || !matchesSimple(current, step.simple)) return false;
        } else {
            let ancestor: StubElement | null = current.parentNode;
            while (ancestor && !matchesSimple(ancestor, step.simple)) {
                ancestor = ancestor.parentNode;
            }
            if (!ancestor) return false;
            current = ancestor;
        }
    }
    return true;
}

export class StubElement extends StubNode {
    readonly tagName: string;
    readonly childNodes: StubNode[] = [];
    readonly attributes = new Map<string, string>();
    readonly style: Record<string, string> = {};
    readonly classList: StubClassList;
    private readonly listeners = new Map<string, Set<EventListenerFn>>();

    value = "";
    checked = false;
    selected = false;
    disabled = false;
    hidden = false;
    open = false;
    indeterminate = false;
    width = 0;
    height = 0;
    offsetWidth = 0;
    offsetHeight = 0;

    constructor(tagName: string) {
        super();
        this.tagName = tagName.toUpperCase();
        this.classList = new StubClassList(this);
    }

    get children(): StubElement[] {
        return this.childNodes.filter((node): node is StubElement => node instanceof StubElement);
    }

    get className(): string {
        return this.attributes.get("class") ?? "";
    }

    set className(value: string) {
        if (value) this.attributes.set("class", String(value));
        else this.attributes.delete("class");
    }

    get id(): string {
        return this.attributes.get("id") ?? "";
    }

    set id(value: string) {
        if (value) this.attributes.set("id", String(value));
        else this.attributes.delete("id");
    }

    get title(): string {
        return this.attributes.get("title") ?? "";
    }

    set title(value: string) {
        this.attributes.set("title", String(value));
    }

    override get textContent(): string {
        return this.childNodes.map((child) => child.textContent).join("");
    }

    override set textContent(value: string) {
        for (const child of this.childNodes) child.parentNode = null;
        this.childNodes.length = 0;
        if (value !== undefined && value !== null && String(value) !== "") {
            this.append(new StubText(String(value)));
        }
    }

    setAttribute(name: string, value: string): void {
        const str = String(value);
        this.attributes.set(name, str);
        if (name === "value") this.value = str;
        else if (name === "disabled") this.disabled = true;
        else if (name === "hidden") this.hidden = true;
    }

    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }

    hasAttribute(name: string): boolean {
        return this.attributes.has(name);
    }

    removeAttribute(name: string): void {
        this.attributes.delete(name);
        if (name === "disabled") this.disabled = false;
        else if (name === "hidden") this.hidden = false;
    }

    append(...nodes: Array<StubNode | string>): void {
        for (const raw of nodes) {
            const node = raw instanceof StubNode ? raw : new StubText(String(raw));
            if (node.parentNode) node.remove();
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    replaceChildren(...nodes: Array<StubNode | string>): void {
        for (const child of this.childNodes) child.parentNode = null;
        this.childNodes.length = 0;
        this.append(...nodes);
    }

    contains(other: StubNode | null): boolean {
        let cur: StubNode | null = other;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
        }
        return false;
    }

    addEventListener(type: string, listener: EventListenerFn): void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
    }

    removeEventListener(type: string, listener: EventListenerFn): void {
        this.listeners.get(type)?.delete(listener);
    }

    dispatchEvent(rawEvent: Partial<StubEvent> & { type: string }): boolean {
        const event: StubEvent = {
            defaultPrevented: false,
            preventDefault() {
                event.defaultPrevented = true;
            },
            stopPropagation() {},
            ...rawEvent,
            type: rawEvent.type,
            target: rawEvent.target ?? this,
            currentTarget: this,
        };
        const list = this.listeners.get(event.type);
        if (list) {
            for (const fn of [...list]) fn(event);
        }
        return !event.defaultPrevented;
    }

    click(): void {
        if (this.disabled) return;
        this.dispatchEvent({ type: "click" });
    }

    focus(): void {}

    getBoundingClientRect(): {
        width: number;
        height: number;
        left: number;
        top: number;
        right: number;
        bottom: number;
    } {
        return { width: 600, height: 220, left: 0, top: 0, right: 600, bottom: 220 };
    }

    getContext(_contextId: string): null {
        return null;
    }

    setPointerCapture(_pointerId: number): void {}

    releasePointerCapture(_pointerId: number): void {}

    hasPointerCapture(_pointerId: number): boolean {
        return false;
    }

    querySelectorAll(selector: string): StubElement[] {
        const chains = selector
            .split(",")
            .map((part) => parseSelectorChain(part))
            .filter((chain) => chain.length > 0);
        const matches: StubElement[] = [];
        const walk = (node: StubElement): void => {
            for (const child of node.children) {
                if (chains.some((chain) => matchesChain(child, chain))) {
                    matches.push(child);
                }
                walk(child);
            }
        };
        walk(this);
        return matches;
    }

    querySelector(selector: string): StubElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }
}

export class StubDocument {
    readonly documentElement = new StubElement("html");
    readonly body = new StubElement("body");
    readonly toasts = new StubElement("div");
    readonly dialog = new StubElement("dialog");
    visibilityState = "visible";
    private readonly listeners = new Map<string, Set<EventListenerFn>>();

    constructor() {
        this.toasts.id = "toasts";
        this.dialog.id = "dialog";
    }

    createElement(tag: string): StubElement {
        return new StubElement(tag);
    }

    createTextNode(text: string): StubText {
        return new StubText(text);
    }

    getElementById(id: string): StubElement | null {
        const found = this.body.querySelector(`#${id}`);
        if (found) return found;
        if (id === "toasts") return this.toasts;
        if (id === "dialog") return this.dialog;
        return null;
    }

    querySelector(selector: string): StubElement | null {
        return this.body.querySelector(selector);
    }

    querySelectorAll(selector: string): StubElement[] {
        return this.body.querySelectorAll(selector);
    }

    addEventListener(type: string, listener: EventListenerFn): void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
    }

    removeEventListener(type: string, listener: EventListenerFn): void {
        this.listeners.get(type)?.delete(listener);
    }

    dispatchEvent(event: Partial<StubEvent> & { type: string }): boolean {
        const full: StubEvent = {
            defaultPrevented: false,
            preventDefault() {
                full.defaultPrevented = true;
            },
            stopPropagation() {},
            ...event,
            type: event.type,
            target: event.target ?? null,
            currentTarget: null,
        };
        for (const fn of [...(this.listeners.get(full.type) ?? [])]) fn(full);
        return !full.defaultPrevented;
    }
}

export interface RecordedRequest {
    method: string;
    path: string;
    body: unknown;
}

export interface FetchRouteResult {
    status?: number;
    data?: unknown;
}

export interface StubDomEnvironment {
    document: StubDocument;
    root: StubElement;
    location: { hash: string; pathname: string };
    requests: RecordedRequest[];
    setFetchHandler: (
        handler: (req: RecordedRequest) => FetchRouteResult | Promise<FetchRouteResult>,
    ) => void;
    cleanup: () => void;
}

const SAVED_GLOBAL_KEYS = [
    "window",
    "document",
    "Node",
    "HTMLInputElement",
    "fetch",
    "location",
    "history",
    "sessionStorage",
    "getComputedStyle",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "queueMicrotask",
    "HashChangeEvent",
] as const;

export function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
}

export function installDomStub(): StubDomEnvironment {
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of SAVED_GLOBAL_KEYS) {
        saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }

    const origQueueMicrotask = globalThis.queueMicrotask;
    let disposed = false;

    const doc = new StubDocument();
    const root = new StubElement("main");
    root.id = "view";
    doc.body.append(root);

    const locationObj = { hash: "", pathname: "/" };
    const storageMap = new Map<string, string>();
    const pendingRafs = new Set<ReturnType<typeof setTimeout>>();
    const requests: RecordedRequest[] = [];

    let fetchHandler: (
        req: RecordedRequest,
    ) => FetchRouteResult | Promise<FetchRouteResult> = () => ({
        status: 200,
        data: {},
    });

    const stubFetch = async (input: unknown, init?: { method?: string; body?: string }) => {
        const path = String(input);
        const method = String(init?.method ?? "GET").toUpperCase();
        let body: unknown = undefined;
        if (typeof init?.body === "string") {
            try {
                body = JSON.parse(init.body);
            } catch {
                body = init.body;
            }
        }
        const req: RecordedRequest = { method, path, body };
        requests.push(req);
        const result = await fetchHandler(req);
        const status = result.status ?? 200;
        const text = result.data === undefined ? "" : JSON.stringify(result.data);
        return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => text,
        };
    };

    const windowStub = {
        devicePixelRatio: 1,
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
            return true;
        },
    };

    class StubResizeObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    }

    class StubHashChangeEvent {
        readonly type: string;
        constructor(type: string) {
            this.type = type;
        }
    }

    class StubHTMLInputElement extends StubElement {}

    Object.assign(globalThis, {
        window: windowStub,
        document: doc,
        Node: StubNode,
        HTMLInputElement: StubHTMLInputElement,
        fetch: stubFetch,
        location: locationObj,
        history: {
            replaceState(_data: unknown, _unused: string, url: string) {
                const hashIdx = url.indexOf("#");
                locationObj.hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
            },
        },
        sessionStorage: {
            getItem: (key: string) => storageMap.get(key) ?? null,
            setItem: (key: string, value: string) => {
                storageMap.set(key, String(value));
            },
            removeItem: (key: string) => {
                storageMap.delete(key);
            },
        },
        getComputedStyle: () => ({
            getPropertyValue: () => "",
        }),
        ResizeObserver: StubResizeObserver,
        requestAnimationFrame: (callback: (time: number) => void) => {
            const id = setTimeout(() => {
                pendingRafs.delete(id);
                callback(Date.now());
            }, 0);
            pendingRafs.add(id);
            return id;
        },
        cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
            pendingRafs.delete(id);
            clearTimeout(id);
        },
        queueMicrotask: (callback: () => void) => {
            origQueueMicrotask(() => {
                if (!disposed) callback();
            });
        },
        HashChangeEvent: StubHashChangeEvent,
    });

    return {
        document: doc,
        root,
        location: locationObj,
        requests,
        setFetchHandler(handler) {
            fetchHandler = handler;
        },
        cleanup() {
            disposed = true;
            for (const id of pendingRafs) clearTimeout(id);
            pendingRafs.clear();
            for (const key of SAVED_GLOBAL_KEYS) {
                const desc = saved.get(key);
                if (desc) {
                    Object.defineProperty(globalThis, key, desc);
                } else {
                    Reflect.deleteProperty(globalThis, key);
                }
            }
        },
    };
}
