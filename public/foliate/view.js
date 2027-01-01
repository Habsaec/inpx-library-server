import * as CFI from './epubcfi.js'
import { TOCProgress, SectionProgress } from './progress.js'
import { Overlayer } from './overlayer.js'
import { textWalker } from './text-walker.js'

const sectionTextNodes = doc => {
    const root = doc?.body ?? doc?.documentElement
    if (!root) return []
    const win = doc.defaultView ?? globalThis
    const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            const parent = node.parentElement?.tagName?.toLowerCase()
            return parent === 'script' || parent === 'style'
                ? win.NodeFilter.FILTER_REJECT
                : win.NodeFilter.FILTER_ACCEPT
        },
    })
    const nodes = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node)
    return nodes
}

const SECTION_TEXT_CACHE = new WeakMap()

const isWhitespaceCode = code => {
    if (code <= 32) return code === 32 || (code >= 9 && code <= 13)
    if (code < 0x1680) return code === 0x00A0
    return code === 0x1680
        || (code >= 0x2000 && code <= 0x200A)
        || code === 0x2028
        || code === 0x2029
        || code === 0x202F
        || code === 0x205F
        || code === 0x3000
        || code === 0xFEFF
}

const allSectionTextNodes = root => {
    const doc = root.ownerDocument ?? root
    const win = doc.defaultView ?? globalThis
    const showText = win.NodeFilter?.SHOW_TEXT ?? 4
    const walker = doc.createTreeWalker(root, showText)
    const nodes = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node)
    return nodes
}

const buildSectionTextIndex = (doc, root) => {
    const nodes = allSectionTextNodes(root)
    const nodeIndex = new Map()
    const baseLen = new Int32Array(nodes.length)
    const startedAt = new Uint8Array(nodes.length)
    const inSpaceAt = new Uint8Array(nodes.length)
    const nodeLengths = new Int32Array(nodes.length)
    const chunks = []
    let len = 0
    let started = false
    let inSpace = false

    for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i]
        nodeIndex.set(node, i)
        baseLen[i] = len
        startedAt[i] = started ? 1 : 0
        inSpaceAt[i] = inSpace ? 1 : 0
        const value = node.nodeValue ?? ''
        nodeLengths[i] = value.length
        let runStart = -1
        for (let j = 0; j < value.length; j += 1) {
            if (isWhitespaceCode(value.charCodeAt(j))) {
                if (runStart >= 0) {
                    chunks.push(value.slice(runStart, j))
                    runStart = -1
                }
                if (started && !inSpace) {
                    chunks.push(' ')
                    len += 1
                    inSpace = true
                }
            } else {
                if (runStart < 0) runStart = j
                len += 1
                started = true
                inSpace = false
            }
        }
        if (runStart >= 0) chunks.push(value.slice(runStart))
    }

    const joined = chunks.join('')
    const text = inSpace && joined.endsWith(' ') ? joined.slice(0, -1) : joined
    const entry = {
        root,
        childCount: root.childNodes?.length ?? 0,
        nodes,
        nodeIndex,
        baseLen,
        startedAt,
        inSpaceAt,
        nodeLengths,
        endLen: len,
        text,
        observer: null,
    }

    const ObserverCtor = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver
    if (typeof ObserverCtor === 'function') {
        try {
            const observer = new ObserverCtor(() => {
                if (SECTION_TEXT_CACHE.get(doc) === entry) SECTION_TEXT_CACHE.delete(doc)
                observer.disconnect()
            })
            observer.observe(root, { subtree: true, childList: true, characterData: true })
            entry.observer = observer
        } catch { /* minimal/mock DOM without MutationObserver support */ }
    }

    SECTION_TEXT_CACHE.set(doc, entry)
    return entry
}

const getSectionTextIndex = doc => {
    const root = doc?.body ?? doc?.documentElement
    if (!root) return null
    let entry = SECTION_TEXT_CACHE.get(doc)
    if (entry) {
        let valid = entry.root === root && (root.childNodes?.length ?? 0) === entry.childCount
        if (valid && entry.observer) {
            const pending = entry.observer.takeRecords?.()
            if (pending && pending.length > 0) valid = false
        } else if (valid) {
            const { nodes, nodeLengths } = entry
            for (let i = 0; i < nodes.length; i += 1) {
                if (nodes[i].isConnected === false || (nodes[i].nodeValue?.length ?? 0) !== nodeLengths[i]) {
                    valid = false
                    break
                }
            }
        }
        if (!valid) {
            try { entry.observer?.disconnect?.() } catch { /* */ }
            SECTION_TEXT_CACHE.delete(doc)
            entry = null
        }
    }
    return entry ?? buildSectionTextIndex(doc, root)
}

const collapsedLengthWithinText = (value, rawOffset, base, started, inSpace) => {
    const limit = Math.max(0, Math.min(value.length, rawOffset))
    let len = base
    let hasStarted = started
    let prevSpace = inSpace
    for (let j = 0; j < limit; j += 1) {
        if (isWhitespaceCode(value.charCodeAt(j))) {
            if (hasStarted && !prevSpace) {
                len += 1
                prevSpace = true
            }
        } else {
            len += 1
            hasStarted = true
            prevSpace = false
        }
    }
    return len
}

export const normalizedSectionText = doc => getSectionTextIndex(doc)?.text ?? ''

// Layout-independent offset of the first visible character. Paginator's numeric
// `fraction` is page/column based and changes with font, viewport and column count.
export const textAnchorFromRange = (doc, range) => {
    if (!doc || !range) return null
    const root = doc.body ?? doc.documentElement
    if (!root?.contains(range.startContainer)) return null
    let index = getSectionTextIndex(doc)
    if (!index) return null

    const container = range.startContainer
    const rawOffset = range.startOffset
    let collapsedLen = null

    if (container.nodeType === 3) {
        const value = container.nodeValue ?? ''
        if (rawOffset < 0 || rawOffset > value.length) return null
        let nodeIdx = index.nodeIndex.get(container)
        if (nodeIdx === undefined) {
            SECTION_TEXT_CACHE.delete(doc)
            index = buildSectionTextIndex(doc, root)
            nodeIdx = index.nodeIndex.get(container)
        }
        if (nodeIdx !== undefined) {
            collapsedLen = collapsedLengthWithinText(
                value,
                rawOffset,
                index.baseLen[nodeIdx],
                index.startedAt[nodeIdx] === 1,
                index.inSpaceAt[nodeIdx] === 1,
            )
        }
    } else {
        const children = container.childNodes
        const childLen = children?.length ?? 0
        if (rawOffset < 0 || rawOffset > childLen) return null
        const { nodes, baseLen, endLen } = index
        if (container === root && rawOffset === 0) {
            collapsedLen = 0
        } else if (nodes.length === 0) {
            collapsedLen = 0
        } else if (rawOffset < childLen && typeof children[rawOffset]?.compareDocumentPosition === 'function') {
            const boundary = children[rawOffset]
            let lo = 0
            let hi = nodes.length
            while (lo < hi) {
                const mid = (lo + hi) >>> 1
                if (boundary.compareDocumentPosition(nodes[mid]) & 2 /* DOCUMENT_POSITION_PRECEDING */) lo = mid + 1
                else hi = mid
            }
            collapsedLen = lo < nodes.length ? baseLen[lo] : endLen
        } else if (rawOffset === childLen && typeof container.compareDocumentPosition === 'function') {
            let lo = 0
            let hi = nodes.length
            while (lo < hi) {
                const mid = (lo + hi) >>> 1
                const pos = container.compareDocumentPosition(nodes[mid])
                if ((pos & 2 /* DOCUMENT_POSITION_PRECEDING */) || (pos & 16 /* DOCUMENT_POSITION_CONTAINED_BY */)) lo = mid + 1
                else hi = mid
            }
            collapsedLen = lo < nodes.length ? baseLen[lo] : endLen
        }
    }

    if (collapsedLen === null) {
        const prefix = doc.createRange()
        prefix.selectNodeContents(root)
        try {
            prefix.setEnd(container, rawOffset)
        } catch {
            return null
        }
        collapsedLen = prefix.toString().replace(/\s+/g, ' ').replace(/^ /, '').length
    }

    const text = index.text
    const textOffset = Math.max(0, Math.min(text.length, collapsedLen))
    return {
        textOffset,
        textQuote: text.slice(textOffset, textOffset + 96),
        textSectionLength: text.length,
        sectionTextFraction: text.length ? textOffset / text.length : 0,
    }
}

const rangeFromTextOffset = (doc, requestedOffset, quote = '') => {
    const nodes = sectionTextNodes(doc)
    if (!nodes.length) return null
    const chars = []
    const points = []
    let pendingSpace = null
    for (const node of nodes) {
        const value = node.nodeValue ?? ''
        for (let offset = 0; offset < value.length; offset += 1) {
            const char = value[offset]
            if (isWhitespaceCode(value.charCodeAt(offset))) {
                if (chars.length && pendingSpace == null) pendingSpace = { node, offset }
                continue
            }
            if (pendingSpace) {
                chars.push(' ')
                points.push(pendingSpace)
                pendingSpace = null
            }
            chars.push(char)
            points.push({ node, offset })
        }
    }
    const normalized = chars.join('')
    let textOffset = Math.max(0, Math.min(normalized.length, Math.round(Number(requestedOffset) || 0)))
    const normalizedQuote = String(quote ?? '').replace(/\s+/g, ' ').trim()
    if (normalizedQuote && normalized.slice(textOffset, textOffset + normalizedQuote.length) !== normalizedQuote) {
        const from = Math.max(0, textOffset - 2000)
        const nearby = normalized.indexOf(normalizedQuote, from)
        if (nearby >= 0 && nearby <= textOffset + 2000) textOffset = nearby
    }
    const point = points[Math.min(textOffset, Math.max(0, points.length - 1))]
    if (!point || !doc.createRange) return null
    const range = doc.createRange()
    const len = point.node.nodeValue?.length ?? 0
    if (point.offset < len) {
        range.setStart(point.node, point.offset)
        range.setEnd(point.node, point.offset + 1)
    } else if (point.offset > 0) {
        range.setStart(point.node, point.offset - 1)
        range.setEnd(point.node, point.offset)
    } else {
        range.setStart(point.node, 0)
        range.collapse(true)
    }
    return range
}

const rangeFromTextFraction = (doc, fraction) => {
    const length = normalizedSectionText(doc).length
    return rangeFromTextOffset(doc, Math.max(0, Math.min(1, Number(fraction) || 0)) * length)
}

const SEARCH_PREFIX = 'foliate-search:'

const isZip = async file => {
    const arr = new Uint8Array(await file.slice(0, 4).arrayBuffer())
    return arr[0] === 0x50 && arr[1] === 0x4b && arr[2] === 0x03 && arr[3] === 0x04
}

const isCBZ = ({ name, type }) =>
    type === 'application/vnd.comicbook+zip' || name.endsWith('.cbz')

const isTXT = ({ name, type }) =>
    type === 'text/plain' || String(name || '').toLowerCase().endsWith('.txt')

const isPDF = async file => {
    const arr = new Uint8Array(await file.slice(0, 5).arrayBuffer())
    return arr[0] === 0x25 && arr[1] === 0x50 && arr[2] === 0x44 && arr[3] === 0x46 && arr[4] === 0x2d
}

const isFB2 = ({ name, type }) =>
    type === 'application/x-fictionbook+xml' || name.endsWith('.fb2')

const isFBZ = ({ name, type }) =>
    type === 'application/x-zip-compressed-fb2'
    || name.endsWith('.fb2.zip') || name.endsWith('.fbz')

const zipFb2Entry = entries =>
    entries.find(entry => !entry.directory && /\.fb2$/i.test(String(entry.filename || '')))

const makeZipLoader = async file => {
    const { configure, ZipReader, BlobReader, TextWriter, BlobWriter } =
        await import('./vendor/zip.js')
    configure({ useWebWorkers: false })
    const reader = new ZipReader(new BlobReader(file))
    const entries = await reader.getEntries()
    const map = new Map(entries.map(entry => [entry.filename, entry]))
    const load = f => (name, ...args) =>
        map.has(name) ? f(map.get(name), ...args) : null
    const loadText = load(entry => entry.getData(new TextWriter()))
    const loadBlob = load((entry, type) => entry.getData(new BlobWriter(type)))
    const getSize = name => map.get(name)?.uncompressedSize ?? 0
    return { entries, loadText, loadBlob, getSize }
}

const getFileEntries = async entry => entry.isFile ? entry
    : (await Promise.all(Array.from(
        await new Promise((resolve, reject) => entry.createReader()
            .readEntries(entries => resolve(entries), error => reject(error))),
        getFileEntries))).flat()

const makeDirectoryLoader = async entry => {
    const entries = await getFileEntries(entry)
    const files = await Promise.all(
        entries.map(entry => new Promise((resolve, reject) =>
            entry.file(file => resolve([file, entry.fullPath]),
                error => reject(error)))))
    const map = new Map(files.map(([file, path]) =>
        [path.replace(entry.fullPath + '/', ''), file]))
    const decoder = new TextDecoder()
    const decode = x => x ? decoder.decode(x) : null
    const getBuffer = name => map.get(name)?.arrayBuffer() ?? null
    const loadText = async name => decode(await getBuffer(name))
    const loadBlob = name => map.get(name)
    const getSize = name => map.get(name)?.size ?? 0
    return { loadText, loadBlob, getSize }
}

export class ResponseError extends Error {}
export class NotFoundError extends Error {}
export class UnsupportedTypeError extends Error {}

const fetchFile = async url => {
    const res = await fetch(url)
    if (!res.ok) throw new ResponseError(
        `${res.status} ${res.statusText}`, { cause: res })
    return new File([await res.blob()], new URL(res.url).pathname)
}

export const makeBook = async (file, options = {}) => {
    if (typeof file === 'string') file = await fetchFile(file)
    let book
    if (file.isDirectory) {
        const loader = await makeDirectoryLoader(file)
        const { EPUB } = await import('./epub.js')
        book = await new EPUB(loader).init()
    }
    else if (!file.size) throw new NotFoundError('File not found')
    else if (await isZip(file)) {
        const loader = await makeZipLoader(file)
        if (isCBZ(file)) {
            const { makeComicBook } = await import('./comic-book.js')
            book = makeComicBook(loader, file)
        }
        else if (isFBZ(file) || zipFb2Entry(loader.entries)) {
            const { makeFB2 } = await import('./fb2.js?v=paper-flow')
            const { entries } = loader
            const entry = zipFb2Entry(entries)
            const blob = await loader.loadBlob((entry ?? entries[0]).filename)
            book = await makeFB2(blob)
        }
        else {
            const { EPUB } = await import('./epub.js')
            book = await new EPUB(loader).init()
        }
    }
    else if (await isPDF(file)) {
        const { makePDF } = await import('./pdf.js')
        book = await makePDF(file, options)
    }
    else if (isTXT(file)) {
        const { makeTXT } = await import('./txt.js')
        book = await makeTXT(file)
    }
    else {
        const { isMOBI, MOBI } = await import('./mobi.js')
        if (await isMOBI(file)) {
            const fflate = await import('./vendor/fflate.js')
            book = await new MOBI({ unzlib: fflate.unzlibSync }).open(file)
        }
        else if (isFB2(file)) {
            const { makeFB2 } = await import('./fb2.js?v=paper-flow')
            book = await makeFB2(file)
        }
    }
    if (!book) throw new UnsupportedTypeError('File type not supported')
    return book
}

class CursorAutohider {
    #timeout
    #el
    #check
    #state
    constructor(el, check, state = {}) {
        this.#el = el
        this.#check = check
        this.#state = state
        if (this.#state.hidden) this.hide()
        this.#el.addEventListener('mousemove', ({ screenX, screenY }) => {
            // check if it actually moved
            if (screenX === this.#state.x && screenY === this.#state.y) return
            this.#state.x = screenX, this.#state.y = screenY
            this.show()
            if (this.#timeout) clearTimeout(this.#timeout)
            if (check()) this.#timeout = setTimeout(this.hide.bind(this), 1000)
        }, false)
    }
    cloneFor(el) {
        return new CursorAutohider(el, this.#check, this.#state)
    }
    hide() {
        this.#el.style.cursor = 'none'
        this.#state.hidden = true
    }
    show() {
        this.#el.style.removeProperty('cursor')
        this.#state.hidden = false
    }
}

class History extends EventTarget {
    #arr = []
    #index = -1
    pushState(x) {
        const last = this.#arr[this.#index]
        if (last === x || last?.fraction && last.fraction === x.fraction) return
        this.#arr[++this.#index] = x
        this.#arr.length = this.#index + 1
        this.dispatchEvent(new Event('index-change'))
    }
    replaceState(x) {
        const index = this.#index
        this.#arr[index] = x
    }
    back() {
        const index = this.#index
        if (index <= 0) return
        const detail = { state: this.#arr[index - 1] }
        this.#index = index - 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    forward() {
        const index = this.#index
        if (index >= this.#arr.length - 1) return
        const detail = { state: this.#arr[index + 1] }
        this.#index = index + 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    get canGoBack() {
        return this.#index > 0
    }
    get canGoForward() {
        return this.#index < this.#arr.length - 1
    }
    clear() {
        this.#arr = []
        this.#index = -1
    }
}

const languageInfo = lang => {
    if (!lang) return {}
    try {
        const canonical = Intl.getCanonicalLocales(lang)[0]
        const locale = new Intl.Locale(canonical)
        const isCJK = ['zh', 'ja', 'kr'].includes(locale.language)
        const direction = (locale.getTextInfo?.() ?? locale.textInfo)?.direction
        return { canonical, locale, isCJK, direction }
    } catch (e) {
        console.warn(e)
        return {}
    }
}

export class View extends HTMLElement {
    #root = this.attachShadow({ mode: 'closed' })
    #sectionProgress
    #tocProgress
    #pageProgress
    #searchGeneration = 0
    #searchResults = new Map()
    #cursorAutohider = new CursorAutohider(this, () =>
        this.hasAttribute('autohide-cursor'))
    isFixedLayout = false
    lastLocation
    history = new History()
    constructor() {
        super()
        this.history.addEventListener('popstate', ({ detail }) => {
            const resolved = this.resolveNavigation(detail.state)
            this.renderer.goTo(resolved)
        })
    }
    async open(book, options) {
        if (typeof book === 'string'
        || typeof book.arrayBuffer === 'function'
        || book.isDirectory) book = await makeBook(book, options)
        this.book = book
        this.language = languageInfo(book.metadata?.language)

        if (book.splitTOCHref && book.getTOCFragment) {
            const ids = book.sections.map(s => s.id)
            const splitHref = book.splitTOCHref.bind(book)
            const getFragment = book.getTOCFragment.bind(book)
            const sizePerLoc = 1500
            const sizePerTimeUnit = 1600
            // `fraction` имеет одну семантику для всех форматов: доля по объёму текста.
            // TOC-индексная шкала FB2 давала одинаковый процент разным главам и не
            // позволяла точно восстановить позицию внутри главы.
            this.#sectionProgress = new SectionProgress(
                book.sections, sizePerLoc, sizePerTimeUnit)
            this.#tocProgress = new TOCProgress()
            await this.#tocProgress.init({
                toc: book.toc ?? [], ids, splitHref, getFragment })
            this.#pageProgress = new TOCProgress()
            await this.#pageProgress.init({
                toc: book.pageList ?? [], ids, splitHref, getFragment })
        }

        this.isFixedLayout = this.book.rendition?.layout === 'pre-paginated'
        if (this.isFixedLayout) {
            await import('./fixed-layout.js')
            this.renderer = document.createElement('foliate-fxl')
            this.renderer.setAttribute('zoom', 'fit-page')
        } else {
            await import('./paginator.js?v=sel2')
            this.renderer = document.createElement('foliate-paginator')
        }
        this.renderer.setAttribute('exportparts', 'head,foot,filter,container')
        this.renderer.addEventListener('load', e => this.#onLoad(e.detail))
        this.renderer.addEventListener('relocate', e => this.#onRelocate(e.detail))
        this.renderer.addEventListener('create-overlayer', e =>
            e.detail.attach(this.#createOverlayer(e.detail)))
        this.renderer.open(book)
        const style = document.createElement('style')
        // foliate-fxl keeps its own `display: flex` (:host) — `block` stacked a two-page spread vertically (landscape CBZ / PDF).
        style.textContent = ':host { display: block; width: 100%; height: 100%; } foliate-paginator { display: block; width: 100%; height: 100%; } foliate-fxl { width: 100%; height: 100%; }'
        this.#root.prepend(style)
        this.#root.append(this.renderer)

        if (book.sections.some(section => section.mediaOverlay)) {
            const activeClass = book.media.activeClass
            const playbackActiveClass = book.media.playbackActiveClass
            this.mediaOverlay = book.getMediaOverlay()
            let lastActive
            this.mediaOverlay.addEventListener('highlight', e => {
                const resolved = this.resolveNavigation(e.detail.text)
                this.renderer.goTo(resolved)
                    .then(() => {
                        const { doc } = this.renderer.getContents()
                            .find(x => x.index = resolved.index)
                        const el = resolved.anchor(doc)
                        el.classList.add(activeClass)
                        if (playbackActiveClass) el.ownerDocument
                            .documentElement.classList.add(playbackActiveClass)
                        lastActive = new WeakRef(el)
                    })
            })
            this.mediaOverlay.addEventListener('unhighlight', () => {
                const el = lastActive?.deref()
                if (el) {
                    el.classList.remove(activeClass)
                    if (playbackActiveClass) el.ownerDocument
                        .documentElement.classList.remove(playbackActiveClass)
                }
            })
        }
    }
    close() {
        this.renderer?.destroy()
        this.renderer?.remove()
        this.#sectionProgress = null
        this.#tocProgress = null
        this.#pageProgress = null
        this.#searchResults = new Map()
        this.lastLocation = null
        this.history.clear()
        this.tts = null
        this.mediaOverlay = null
    }
    goToTextStart() {
        return this.goTo(this.book.landmarks
            ?.find(m => m.type.includes('bodymatter') || m.type.includes('text'))
            ?.href ?? this.book.sections.findIndex(s => s.linear !== 'no'))
    }
    async init({ lastLocation, showTextStart }) {
        const resolved = lastLocation ? this.resolveNavigation(lastLocation) : null
        if (resolved) {
            await this.renderer.goTo(resolved)
            this.history.pushState(lastLocation)
        }
        else if (showTextStart) await this.goToTextStart()
        else {
            this.history.pushState(0)
            await this.next()
        }
    }
    #emit(name, detail, cancelable) {
        return this.dispatchEvent(new CustomEvent(name, { detail, cancelable }))
    }
    #onRelocate({ reason, range, index, fraction, size }) {
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const doc = range?.startContainer?.ownerDocument
        const textAnchor = textAnchorFromRange(doc, range)
        const useText = Number(textAnchor?.textOffset) > 0
        const progress = this.#sectionProgress?.getProgress(
            index,
            useText ? textAnchor.sectionTextFraction : fraction,
            useText ? 0 : size,
            tocItem, range) ?? {}
        const pageItem = this.#pageProgress?.getProgress(index, range)
        const cfi = this.getCFI(index, range)
        this.lastLocation = {
            ...progress,
            ...(textAnchor ?? {}),
            tocItem,
            pageItem,
            cfi,
            range,
            reason,
        }
        if (reason === 'snap' || reason === 'page' || reason === 'scroll')
            this.history.replaceState(cfi)
        this.#emit('relocate', this.lastLocation)
    }
    #onLoad({ doc, index }) {
        // set language and dir if not already set
        doc.documentElement.lang ||= this.language.canonical ?? ''
        if (!this.language.isCJK)
            doc.documentElement.dir ||= this.language.direction ?? ''

        this.#handleLinks(doc, index)
        this.#cursorAutohider.cloneFor(doc.documentElement)

        this.#emit('load', { doc, index })
    }
    #handleLinks(doc, index) {
        const { book } = this
        const section = book.sections[index]
        doc.addEventListener('click', e => {
            const a = e.target.closest('a[href]')
            if (!a) return
            e.preventDefault()
            /* Берём атрибут href, не свойство a.href: в iframe оно даёт blob:…#… и ломает resolveHref. */
            let href_ = (a.getAttribute('href') || a.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') || '').trim()
            if (!href_) return
            if (href_.startsWith('blob:')) {
                try {
                    const u = new URL(href_)
                    href_ = u.hash || href_
                } catch { /* keep href_ */ }
            }
            let href = section?.resolveHref?.(href_) ?? href_
            if (href != null && typeof href !== 'string')
                href = href instanceof URL ? href.href : String(href)
            if (book?.isExternal?.(href))
                Promise.resolve(this.#emit('external-link', { a, href }, true))
                    .then(x => x ? globalThis.open(href, '_blank') : null)
                    .catch(e => console.error(e))
            else Promise.resolve(this.#emit('link', { a, href }, true))
                .then(x => x ? this.goTo(href) : null)
                .catch(e => console.error(e))
        })
    }
    async addAnnotation(annotation, remove) {
        const { value } = annotation
        if (value.startsWith(SEARCH_PREFIX)) {
            const cfi = value.replace(SEARCH_PREFIX, '')
            const { index, anchor } = await this.resolveNavigation(cfi)
            const obj = this.#getOverlayer(index)
            if (obj) {
                const { overlayer, doc } = obj
                if (remove) {
                    overlayer.remove(value)
                    return
                }
                const range = doc ? anchor(doc) : anchor
                overlayer.add(value, range, Overlayer.outline)
            }
            return
        }
        const resolved = await this.resolveNavigation(value)
        const { index } = resolved
        for (const segment of resolved.segments ?? [resolved]) {
            const obj = this.#getOverlayer(segment.index)
            if (!obj) continue
            const { anchor } = segment
            const { overlayer, doc } = obj
            overlayer.remove(value)
            if (!remove) {
                const range = doc ? anchor(doc) : anchor
                const draw = (func, opts) => overlayer.add(value, range, func, opts)
                this.#emit('draw-annotation', { draw, annotation, doc, range })
            }
        }
        const label = this.#tocProgress.getProgress(index)?.label ?? ''
        return { index, label }
    }
    deleteAnnotation(annotation) {
        return this.addAnnotation(annotation, true)
    }
    #getOverlayer(index) {
        return this.renderer.getContents()
            .find(x => x.index === index && x.overlayer)
    }
    #createOverlayer({ doc, index }) {
        const overlayer = new Overlayer(doc)
        doc.addEventListener('click', e => {
            const [value, range] = overlayer.hitTest(e)
            if (value && !value.startsWith(SEARCH_PREFIX)) {
                this.#emit('show-annotation', { value, index, range })
            }
        }, false)

        const list = this.#searchResults.get(index)
        if (list) for (const item of list) this.addAnnotation(item)

        this.#emit('create-overlay', { index })
        return overlayer
    }
    async showAnnotation(annotation) {
        const { value } = annotation
        const resolved = await this.goTo(value)
        if (resolved) {
            const { index, anchor } = resolved
            const { doc } =  this.#getOverlayer(index)
            const range = anchor(doc)
            this.#emit('show-annotation', { value, index, range })
        }
    }
    getCFI(index, range) {
        const baseCFI = this.book.sections[index].cfi ?? CFI.fake.fromIndex(index)
        if (!range) return baseCFI
        return CFI.joinIndir(baseCFI, CFI.fromRange(range))
    }
    resolveCFI(cfi) {
        if (this.book.resolveCFI)
            return this.book.resolveCFI(cfi)
        else {
            const parts = CFI.parse(cfi)
            const index = CFI.fake.toIndex((parts.parent ?? parts).shift())
            const anchor = doc => CFI.toRange(doc, parts)
            return { index, anchor }
        }
    }
    resolveNavigation(target) {
        try {
            if (typeof target === 'number') return { index: target }
            if (typeof target.fraction === 'number') {
                const [index, anchor] = this.#sectionProgress.getSection(target.fraction)
                return { index, anchor }
            }
            if (CFI.isCFI.test(target)) {
                if (CFI.isMalformedLocationCfi(target)) return
                return this.resolveCFI(target)
            }
            return this.book.resolveHref(target)
        } catch (e) {
            console.error(e)
            console.error(`Could not resolve target ${target}`)
        }
    }
    async goTo(target) {
        const resolved = this.resolveNavigation(target)
        try {
            await this.renderer.goTo(resolved)
            this.history.pushState(target)
            return resolved
        } catch(e) {
            console.error(e)
            console.error(`Could not go to ${target}`)
        }
    }
    async goToFraction(frac) {
        const [index, anchor] = this.#sectionProgress.getSection(frac)
        await this.renderer.goTo({
            index,
            anchor: doc => rangeFromTextFraction(doc, anchor),
        })
        this.history.pushState({ fraction: frac })
    }
    async goToTextAnchor(index, textOffset, textQuote = '') {
        await this.renderer.goTo({
            index,
            anchor: doc => rangeFromTextOffset(doc, textOffset, textQuote),
        })
    }
    async select(target) {
        try {
            const obj = await this.resolveNavigation(target)
            await this.renderer.goTo({ ...obj, select: true })
            this.history.pushState(target)
        } catch(e) {
            console.error(e)
            console.error(`Could not go to ${target}`)
        }
    }
    deselect() {
        for (const { doc } of this.renderer.getContents())
            doc.defaultView.getSelection().removeAllRanges()
    }
    getSectionFractions() {
        return (this.#sectionProgress?.sectionFractions ?? [])
            .map(x => x + Number.EPSILON)
    }
    getProgressOf(index, range) {
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const pageItem = this.#pageProgress?.getProgress(index, range)
        return { tocItem, pageItem }
    }
    async getTOCItemOf(target) {
        try {
            const { index, anchor } = await this.resolveNavigation(target)
            const doc = await this.book.sections[index].createDocument()
            const frag = anchor(doc)
            const isRange = frag instanceof Range
            const range = isRange ? frag : doc.createRange()
            if (!isRange) range.selectNodeContents(frag)
            return this.#tocProgress.getProgress(index, range)
        } catch(e) {
            console.error(e)
            console.error(`Could not get ${target}`)
        }
    }
    async prev(distance) {
        await this.renderer.prev(distance)
    }
    async next(distance) {
        await this.renderer.next(distance)
    }
    goLeft() {
        return this.book.dir === 'rtl' ? this.next() : this.prev()
    }
    goRight() {
        return this.book.dir === 'rtl' ? this.prev() : this.next()
    }
    async * #searchSection(matcher, query, index) {
        const doc = await this.book.sections[index].createDocument()
        for (const { range, excerpt } of matcher(doc, query))
            yield { cfi: this.getCFI(index, range), excerpt }
    }
    async * #searchBook(matcher, query) {
        const { sections } = this.book
        let lastYield = performance.now()
        for (const [index, { createDocument }] of sections.entries()) {
            if (!createDocument) continue
            // FB2 documents can resolve synchronously. Give Back and cancellation a turn.
            if (performance.now() - lastYield > 40) {
                await new Promise(resolve => setTimeout(resolve, 0))
                lastYield = performance.now()
            }
            const doc = await createDocument()
            const groups = []
            let previous
            for (const { range, excerpt } of matcher(doc, query)) {
                const chapter = this.#tocProgress?.getProgress(index, range)
                if (!groups.length || previous !== chapter) {
                    groups.push({ label: chapter?.label ?? '', subitems: [] })
                    previous = chapter
                }
                groups[groups.length - 1].subitems.push({ cfi: this.getCFI(index, range), excerpt })
            }
            const progress = (index + 1) / sections.length
            yield { progress }
            if (groups.length) yield { index, groups }
        }
    }
    async * search(opts) {
        this.clearSearch()
        const generation = this.#searchGeneration
        const { searchMatcher } = await import('./search.js')
        if (generation !== this.#searchGeneration) return
        const { query, index } = opts
        const matcher = searchMatcher(textWalker,
            { defaultLocale: this.language.canonical, ...opts })
        const iter = index != null
            ? this.#searchSection(matcher, query, index)
            : this.#searchBook(matcher, query)

        const list = []
        this.#searchResults.set(index, list)

        for await (const result of iter) {
            if (generation !== this.#searchGeneration) return
            if (result.groups) {
                const list = result.groups.flatMap(group =>
                    group.subitems.map(({ cfi }) => ({ value: SEARCH_PREFIX + cfi })))
                this.#searchResults.set(result.index, list)
                for (const item of list) this.addAnnotation(item)
                for (const group of result.groups) {
                    if (generation !== this.#searchGeneration) return
                    yield group
                }
            }
            else {
                if (result.cfi) {
                    const item = { value: SEARCH_PREFIX + result.cfi }
                    list.push(item)
                    this.addAnnotation(item)
                }
                yield result
            }
        }
        yield 'done'
    }
    clearSearch() {
        this.#searchGeneration++
        for (const list of this.#searchResults.values())
            for (const item of list) this.deleteAnnotation(item)
        this.#searchResults.clear()
    }
    async initTTS(granularity = 'word', force = false) {
        const first = this.renderer.getContents()[0]
        if (!first?.doc) return
        const doc = first.doc
        if (!force && this.tts && this.tts.doc === doc) return
        const { TTS } = await import('./tts.js')
        const TTS_HL = 'foliate-tts-highlight'
        // Не использовать Selection: на Android это открывает меню заметок.
        // Скролл без select + подсветка через Overlayer.
        this.tts = new TTS(doc, textWalker, range => {
            this.renderer.scrollToAnchor(range, false)
            try {
                const contents = this.renderer.getContents?.() || []
                const hit = contents.find(c => c.doc === doc) || contents[0]
                const overlayer = hit?.overlayer
                if (overlayer && range) {
                    overlayer.remove(TTS_HL)
                    overlayer.add(TTS_HL, range.cloneRange(), Overlayer.highlight, {
                        color: 'rgba(100, 100, 100, 0.35)',
                    })
                }
                doc.defaultView?.getSelection?.()?.removeAllRanges?.()
            } catch { /* */ }
        }, granularity)
        this.tts.clearHighlight = () => {
            try {
                const contents = this.renderer.getContents?.() || []
                for (const c of contents) c?.overlayer?.remove(TTS_HL)
            } catch { /* */ }
        }
    }
    startMediaOverlay() {
        const { index } = this.renderer.getContents()[0]
        return this.mediaOverlay.start(index)
    }
}

customElements.define('foliate-view', View)
