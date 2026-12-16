// Client-half smoke test: loads lib/client.js through a fake
// window.__ModuleLoader__, feeds it a fake React and a fake cordis ctx, then
// checks the three slot registrations and the mode switch.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const clientPath = process.env.CLIENT_JS ?? new URL('../lib/client.js', import.meta.url)
const source = readFileSync(clientPath, 'utf8')

const registrations = []
const documentListeners = {}
const effects = []
let styleCount = 0
let panel = 'conversation'
const storage = new Map([['chat-switch.mode', 'chat']])

const fakeReact = {
  Component: class Component { constructor(props) { this.props = props; this.state = {} } },
  createElement: (type, props, ...children) => ({ type, props, children }),
  createPortal: undefined,
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: fn => fn(),
  useCallback: fn => fn,
  useRef: initial => ({ current: initial }),
  useSyncExternalStore: (subscribe, get) => get(),
}

const ctx = {
  slots: {
    spec: key => (['sidebar.session.action', 'main', 'sidebar.workspaces'].includes(key) ? { kind: 'single' } : undefined),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => { registrations.splice(registrations.findIndex(entry => entry.options === options), 1) }
    },
  },
  get: name => (name === 'layout' ? { selectPanel: id => { panel = id } } : undefined),
  effect: fn => { const dispose = fn(); effects.push(dispose); return dispose },
  on: () => () => {},
  logger: console,
}

const sandbox = {
  window: {
    __ModuleLoader__: { load: ({ id, factory }) => { sandbox.__module = { id, exports: factory(spec => (spec === 'react' ? fakeReact : (() => { throw new Error(`unexpected require: ${spec}`) })())) } } },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    location: { origin: 'http://127.0.0.1:3120' },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, value) },
    },
    setTimeout: (fn) => { fn(); return 0 },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    open: () => {},
  },
  document: {
    createElement: () => ({ dataset: {}, style: {}, remove: () => { styleCount -= 1 } }),
    head: { appendChild: () => { styleCount += 1 } },
    querySelector: () => null,
    addEventListener: (type, fn) => { (documentListeners[type] ??= []).push(fn) },
    removeEventListener: (type, fn) => {
      const list = documentListeners[type]
      if (list === undefined) return
      const index = list.indexOf(fn)
      if (index >= 0) list.splice(index, 1)
    },
  },
  console,
  fetch: async () => ({ ok: true, status: 200, text: async () => '{"signedIn":false}' }),
  setTimeout: (fn) => { fn(); return 0 },
  clearTimeout: () => {},
  setInterval: () => 0,
  clearInterval: () => {},
  URL,
}

Object.assign(sandbox, { TextEncoder, TextDecoder, DecompressionStream, Response, Blob, atob, btoa })
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'client.js' })

const mod = sandbox.__module
if (mod === undefined) throw new Error('module did not register')
if (mod.id !== 'dsh-chat-switch') throw new Error(`wrong id: ${mod.id}`)
if (typeof mod.exports.apply !== 'function') throw new Error('apply missing')
if (!Array.isArray(mod.exports.inject)) throw new Error('inject missing')

mod.exports.apply(ctx)

const names = registrations.map(entry => entry.options.key === undefined ? entry.options.name : `${entry.options.name}:${entry.options.key}`)
console.log('registrations:', names)
console.log('styles injected:', styleCount)
console.log('panel after apply (chat mode off):', panel)

const layer = registrations.find(entry => entry.options.name === 'sidebar.session.action')
if (layer === undefined) throw new Error('session.action layer not registered')
const mainPanel = registrations.find(entry => entry.options.name === 'main')
if (mainPanel?.options.key !== 'chat') throw new Error('main:chat not registered')
if (!registrations.some(entry => entry.options.name === 'sidebar.workspaces')) throw new Error('workspace takeover missing in chat mode')

// A shipped New-session click must leave Chat before the shell opens the
// Session: the workspace browser returns and the switch follows.
const shellButton = {
  classList: { contains: () => false },
  getAttribute: name => (name === 'aria-label' ? '新建会话' : null),
  closest: () => shellButton,
}
const clickListeners = documentListeners.click ?? []
if (clickListeners.length !== 1) throw new Error(`expected one document click listener, got ${clickListeners.length}`)
clickListeners[0]({ target: shellButton })
const afterNewSession = registrations.map(entry => entry.options.name)
console.log('mode after shell 新会话 click:', storage.get('chat-switch.mode'), '| panel:', panel, '| workspaces held:', afterNewSession.includes('sidebar.workspaces'))
if (storage.get('chat-switch.mode') !== 'harness') throw new Error('new-session click did not switch to Harness')
if (afterNewSession.includes('sidebar.workspaces')) throw new Error('workspace takeover survived the new-session click')

// The switch still renders both segments and re-takes the Workspace region.
const renderButtons = () => {
  const layered = layer.component({ wide: true, children: { type: 'button', props: {}, children: ['新会话'] } })
  const tree = layered.children[0].type(layered.children[0].props)
  return tree.children[0].children.flat(2)
}
const chatSegment = renderButtons().find(button => button.children[0] === 'Chat')
chatSegment.props.onClick()
console.log('mode after Chat click:', storage.get('chat-switch.mode'), '| workspaces back:', registrations.some(entry => entry.options.name === 'sidebar.workspaces'))
if (storage.get('chat-switch.mode') !== 'chat') throw new Error('Chat click did not return to Chat')
if (!registrations.some(entry => entry.options.name === 'sidebar.workspaces')) throw new Error('workspace takeover missing after Chat click')

const harness = renderButtons().find(button => button.children[0] === 'Harness')
harness.props.onClick()
console.log('mode after Harness click:', storage.get('chat-switch.mode'), '| panel:', panel)
console.log('registrations after flip:', registrations.map(entry => entry.options.name))

// Token extraction accepts whatever the user managed to copy.
const extract = mod.exports.__internals.extractToken
const tokenCases = [
  ['abc.def.ghi', 'abc.def.ghi'],
  ['Bearer abc123', 'abc123'],
  ['{"userToken":"tok_12345"}', 'tok_12345'],
  ['curl https://chat.deepseek.com -H "authorization: Bearer TOK555"', 'TOK555'],
  ['"quotedToken"', 'quotedToken'],
  ['Authorization: Bearer t0k.en-1', 't0k.en-1'],
]
let tokenBad = 0
for (const [input, want] of tokenCases) {
  const got = extract(input)
  if (got !== want) { tokenBad += 1; console.log('FAIL token', JSON.stringify(input), '->', got) }
}
console.log('token extraction:', tokenBad === 0 ? 'all shapes pass' : tokenBad + ' failed')

// Markdown rendering must produce blocks without throwing.
try {
  const blocks = mod.exports.__internals.renderMarkdown('# 标题\n\n- 一\n- 二\n\n**粗体**与`code`')
  console.log('markdown blocks:', Array.isArray(blocks) ? blocks.length : typeof blocks)
} catch (error) {
  console.log('markdown FAIL', error)
}

// The Chat surface renders in both shapes: a centred hero card when empty,
// and the web-style column plus a docked card once there are messages.
const { store: chatStore, Composer, ChatMain, MessageRow, docxToMarkdown, previewFormat } = mod.exports.__internals
const flatten = node => {
  if (node === null || node === undefined || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(flatten)
  return [node, ...flatten(node.children)]
}
const classNames = node => flatten(node)
  .filter(entry => entry !== null && typeof entry === 'object' && entry.props != null && typeof entry.props.className === 'string')
  .map(entry => entry.props.className)
const texts = node => flatten(node)
  .filter(entry => entry !== null && typeof entry === 'object' && Array.isArray(entry.children))
  .map(entry => entry.children.filter(child => typeof child === 'string').join(''))
  .filter(text => text !== '')
// Shallow-expands plain function components (Composer's SendButton) for assertions.
const expandFns = node => {
  if (node === null || node === undefined) return []
  if (Array.isArray(node)) return node.flatMap(expandFns)
  if (typeof node !== 'object') return []
  const type = node.type
  const isPlainFn = typeof type === 'function' && Object.getOwnPropertyNames(type.prototype ?? {}).length <= 1
  if (isPlainFn) return expandFns(type(node.props ?? {}))
  return [{
    ...node,
    children: (Array.isArray(node.children) ? node.children : [])
      .flatMap(child => (typeof child === 'string' ? [child] : expandFns(child))),
  }]
}

chatStore.set({
  status: { signedIn: true, chatOrigin: 'https://chat.deepseek.com' },
  messages: [],
  messagesLoading: false,
  sending: false,
  draft: '',
})
const heroClasses = classNames(ChatMain())
console.log('hero surface:', ['csx-hero', 'csx-hero-card'].every(name => heroClasses.includes(name)) ? 'ok' : 'MISSING ' + heroClasses.join(','))
const heroCard = Composer({ variant: 'hero' })
const heroCardClasses = classNames(heroCard)
const expandedHero = expandFns(heroCard)
const heroLabels = texts(expandedHero)
const iconSvgs = flatten(expandedHero)
  .filter(entry => entry !== null && typeof entry === 'object' && typeof entry.props?.dangerouslySetInnerHTML?.__html === 'string'
    && entry.props.dangerouslySetInnerHTML.__html.includes('<svg'))
console.log('hero card:', heroCardClasses.includes('csx-card') ? 'ok' : 'MISSING csx-card',
  '| tools:', ['深度思考', '智能搜索'].every(label => heroLabels.some(text => text.includes(label))) ? 'ok' : 'MISSING tools')
const heroMain = ChatMain()
const heroDrop = flatten(expandFns(heroMain))
  .filter(entry => entry !== null && typeof entry === 'object' && entry.props !== undefined)
const mainNode = heroDrop.find(entry => String(entry?.props?.className ?? '').includes('csx-main'))
console.log('drop target:',
  typeof mainNode?.props?.onDrop === 'function' && typeof mainNode?.props?.onDragOver === 'function'
    ? 'ok' : 'MISSING onDrop/onDragOver',
  '| upload limits:', /MAX_UPLOAD_BYTES = 100 \* 1024 \* 1024/.test(source) && /MAX_UPLOAD_FILES = 50/.test(source) ? 'ok' : 'MISSING limits',
  '| drop css:', source.includes('.csx-drop {') ? 'ok' : 'MISSING css',
  '| hero note:', source.includes('.csx-hero > .csx-msg-note { text-align:center') ? 'ok' : 'MISSING note')
chatStore.set({ mode: 'chat', messages: [{ id: 'a' }] })
chatStore.set(state => ({ docPreview: { name: 'x', url: 'u', text: 't', error: '', loading: false } }))
console.log('store merge:', chatStore.get().mode === 'chat' && chatStore.get().messages.length === 1 && chatStore.get().docPreview?.name === 'x' ? 'ok' : 'LOST STATE')
chatStore.set({ docPreview: null })
{
  const xml = '<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>标题</w:t></w:r></w:p>'
    + '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>要点</w:t></w:r></w:p>'
    + '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>粗</w:t></w:r><w:r><w:t>体混排</w:t></w:r></w:p>'
  const converted = await docxToMarkdown(xml, async () => ({ dataUrl: '', unsupported: '' }))
  console.log('docx markdown:', converted.includes('# 标题') && converted.includes('- 要点') && converted.includes('**粗**') ? 'ok' : 'BAD ' + JSON.stringify(converted))
  console.log('doc format:', previewFormat('a.md') === 'markdown' && previewFormat('a.docx') === 'markdown' && previewFormat('a.txt') === 'text' ? 'ok' : 'BAD')
}
console.log('doc panel:', source.includes('.csx-docpanel-body') && /docPreview/.test(source) ? 'ok' : 'MISSING')
console.log('preview routes:',
  /function isPreviewable\(name\)/.test(source) && /async function extractDocxText\(file\)/.test(source) ? 'ok' : 'MISSING docx helpers',
  '| lightbox:', source.includes('.csx-lightbox-inner') ? 'ok' : 'MISSING inner',
  '| upload note:', source.includes('csx-upload-note') ? 'ok' : 'MISSING note')
console.log('web sync:',
  source.includes('/model-configs') && source.includes('/file/preview/lookup') && source.includes('/file/preview/web') ? 'ok' : 'MISSING',
  '| dynamic limits:', /function currentLimits\(\)/.test(source) ? 'ok' : 'MISSING')

// Errors: one dismissible banner in the chat surface only, cleared on close
// and when another conversation is opened.
{
  chatStore.set({ error: '「a.docx」的预览缓存已失效，请重新上传该文件后再点' })
  const errorView = expandFns(ChatMain())
  const notices = flatten(errorView).filter(entry => entry !== null && typeof entry === 'object'
    && String(entry.props?.className ?? '').split(' ').includes('csx-notice'))
  const closeButton = flatten(errorView).find(entry => entry !== null && typeof entry === 'object'
    && entry.props?.className === 'csx-notice-close')
  console.log('error notice:',
    notices.length === 1 ? 'ok (single banner)' : `BAD (${notices.length})`,
    '| close:', typeof closeButton?.props?.onClick === 'function' ? 'ok' : 'MISSING',
    '| composer clean:', !classNames(expandFns(Composer({ variant: 'dock' }))).some(name => name.includes('csx-error')) ? 'ok' : 'DUP')
  closeButton?.props?.onClick?.()
  console.log('error dismiss:', chatStore.get().error === null ? 'ok' : 'STILL SET',
    '| cleared on open:',
    /store\.set\(\{ activeId: id, messages: \[\], messagesLoading: true, messagesError: null, error: null \}\)/.test(source) ? 'ok' : 'MISSING')
}
// The web model sheet drives upload limits, feature switches and the
// file/search conflict instead of the old hardcoded defaults.
{
  chatStore.set({
    modelConfigs: [{
      modelType: 'default', name: '快速模式', enabled: true, switchable: true, isDefault: true,
      thinking: true, search: true,
      file: { maxCount: 20, maxBytes: 100 * 1024 * 1024, conflictWithSearch: true },
    }],
    modelType: 'default',
    attachments: [{ id: 'f1', name: 'a.txt' }],
  })
  const limits = mod.exports.__internals.currentLimits()
  const composer = expandFns(Composer({ variant: 'dock' }))
  const blocked = flatten(composer).find(entry => entry !== null && typeof entry === 'object'
    && entry.props?.title === '请先删除文件再开启联网搜索')
  console.log('model limits:', limits.maxFiles === 20 && limits.maxMB === 100 && limits.conflictWithSearch === true ? 'ok' : 'BAD',
    '| search blocked with files:', blocked?.props?.disabled === true ? 'ok' : 'MISSING')
  chatStore.set({ modelConfigs: [], modelType: '', attachments: [] })
}
// History attachments carry signed_path metadata from the Host.
{
  const row = MessageRow({
    message: {
      role: 'user', text: '',
      fileItems: [
        { id: 'file-1', name: 'report.docx', signedPath: '/file?file_id=1&state=x', isImage: false, size: 10577479 },
        { id: 'file-2', name: 'shot.png', signedPath: '/file?file_id=2&state=y', isImage: true },
      ],
    },
  })
  const expanded = expandFns(row)
  const openButtons = flatten(expanded).filter(entry => entry !== null && typeof entry === 'object'
    && String(entry.props?.className ?? '').split(' ').includes('csx-filecard'))
  console.log('history files:', openButtons.length === 2 ? 'ok (2)' : `BAD (${openButtons.length})`,
    '| image preview:', openButtons.some(entry => entry.props.title === '预览图片') ? 'ok' : 'MISSING',
    '| card meta:', texts(expanded).includes('DOCX 10.09MB') ? 'ok' : 'MISSING')
}
chatStore.set({ messages: [] })
chatStore.set({ messages: [{ id: 'm1', role: 'assistant', text: 'hi' }] })
console.log('web layout:',
  mod.exports.__internals.chatWidthAxis().content === 768 ? 'ok (768)' : 'BAD',
  '| file size:', mod.exports.__internals.formatFileSize(10577479) === '10.09MB' ? 'ok' : 'BAD',
  '| disclaimer:', classNames(ChatMain()).includes('csx-web-note') ? 'ok' : 'MISSING')
chatStore.set({ messages: [] })
console.log('hero icons:', iconSvgs.length >= 4 ? `ok (${iconSvgs.length} glyphs)` : `MISSING glyphs (${iconSvgs.length})`,
  '| hero mark:', classNames(expandFns(ChatMain())).includes('csx-hero-mark') ? 'ok' : 'MISSING whale')

chatStore.set({
  messages: [
    { id: 'u1', role: 'user', text: '你好' },
    { id: 'a1', role: 'assistant', text: '你好呀', sources: [{ url: 'https://example.com', title: '示例' }] },
  ],
})
const threadClasses = classNames(ChatMain())
console.log('thread surface:',
  ['csx-web-scroll', 'csx-web-col', 'csx-dock'].every(name => threadClasses.includes(name)) ? 'ok' : 'MISSING ' + threadClasses.join(','))
{
  const scrollNode = flatten(expandFns(ChatMain())).find(entry => entry !== null && typeof entry === 'object'
    && entry.props?.className === 'csx-web-scroll')
  console.log('scroll anchor:', scrollNode?.props?.ref !== undefined && typeof scrollNode?.props?.onScroll === 'function' ? 'ok' : 'MISSING')
}
const assistantRow = MessageRow({ message: chatStore.get().messages[1] })
const flatAssistant = flatten(assistantRow)
const noteText = texts(assistantRow)
console.log('message footer:',
  flatAssistant.some(entry => entry !== null && typeof entry === 'object' && entry.props != null && entry.props.className === 'csx-sources') ? 'sources ok' : 'MISSING sources',
  '|', noteText.includes('1 个网页') ? 'count ok' : 'MISSING count',
  '|', flatAssistant.some(entry => entry !== null && typeof entry === 'object'
    && entry.props?.className === 'csx-src-favicon' && String(entry.props.src).endsWith('/favicon.ico')) ? 'favicon ok' : 'MISSING favicon',
  '|', texts(ChatMain()).includes('内容由 AI 生成，请仔细甄别') ? 'note ok' : 'MISSING note')

const actionButtons = flatten(expandFns(assistantRow)).filter(entry => entry !== null && typeof entry === 'object'
  && entry.props?.className === 'csx-act')
const actionTitles = actionButtons.map(entry => entry.props['aria-label']).join(',')
console.log('answer actions:',
  actionButtons.length === 4 ? 'ok (4)' : `MISSING (${actionButtons.length})`,
  '|', ['复制', '重新生成', '朗读', '分享'].every(label => actionTitles.includes(label)) ? 'labels ok' : `MISSING ${actionTitles}`,
  '|', actionButtons.filter(entry => flatten(entry).some(child => child !== null && typeof child === 'object'
    && typeof child.props?.dangerouslySetInnerHTML?.__html === 'string')).length === 4 ? 'glyphs ok' : 'MISSING glyphs',
  '|', !flatten(expandFns(MessageRow({ message: chatStore.get().messages[1], streaming: true })))
    .some(entry => entry !== null && typeof entry === 'object' && entry.props?.className === 'csx-actions') ? 'hidden while streaming' : 'shown while streaming')

// Per-turn usage breakdown (server returns it once the client version matches the web).
{
  const breakdown = {
    title: '本轮消耗额度',
    description: '按「高峰时段」价格计算',
    badges: [{ text: '免费', style: 'secondary' }],
    cost: [{ value: '0.057796 元' }],
    notices: [{ segments: [
      { text: '空闲时段', tooltip: { text: '北京时间：周一至周五 0:00–9:00…' } },
      { text: ' 价格减半，错峰使用可减少消耗' },
    ] }],
    sections: [{ items: [
      { title: 'OCR', unitPrice: '1.5 元 / 1,000 页', quantity: '17 页', cost: '0.0255 元' },
      { title: '输入', subtitle: '缓存未命中', unitPrice: '2 元 / 百万 tokens', quantity: '6,984 tokens', cost: '0.013968 元' },
      { title: '输出', unitPrice: '8 元 / 百万 tokens', quantity: '2,291 tokens', cost: '0.018328 元' },
    ] }],
    footer: { text: '截至本轮，对话长度已用 1%', progress: 0.00748566658266129 },
  }
  const usageTree = expandFns(mod.exports.__internals.UsageBreakdown({ data: breakdown }))
  const usageText = texts(usageTree).join(' | ')
  console.log('usage breakdown:',
    ['本轮消耗额度', '免费', '0.057796 元', '缓存未命中', '6,984 tokens', '1.5 元 / 1,000 页', '1%'].every(part => usageText.includes(part)) ? 'ok' : `BAD ${usageText}`,
    '| term tooltip:', flatten(usageTree).some(entry => entry?.props?.className === 'csx-usage-term' && typeof entry.props.title === 'string') ? 'ok' : 'MISSING')
  const usageRow = MessageRow({ message: { ...chatStore.get().messages[1], usageBreakdown: breakdown } })
  const usageButtons = flatten(expandFns(usageRow)).filter(entry => entry?.props?.className === 'csx-act')
  console.log('usage action:', usageButtons.some(entry => entry.props['aria-label'] === '本轮消耗额度') ? 'ok' : 'MISSING',
    '| count:', usageButtons.length)
}

// TIP fragments render above the collapsible thinking row, which is labelled
// like the web ("已思考（用时 X 秒）") and uses a chevron that turns down when open.
{
  const tipMessage = {
    id: 'a2', role: 'assistant', text: '正文', thinking: '推理过程', thinkMs: 14810,
    tips: [{ content: '由于算力不足，DeepSeek 最多阅读前 20 页或 1 万 token', style: 'INFO' }],
  }
  const tipTree = expandFns(MessageRow({ message: tipMessage }))
  const flatTip = flatten(tipTree)
  const tipIndex = flatTip.findIndex(entry => entry?.props?.className === 'csx-tip')
  const thinkIndex = flatTip.findIndex(entry => entry?.props?.className === 'csx-think')
  console.log('tip above thinking:',
    tipIndex >= 0 && thinkIndex >= 0 && tipIndex < thinkIndex ? 'ok' : `BAD ${tipIndex}/${thinkIndex}`,
    '| thinking label:', texts(tipTree).includes('已思考（用时 15 秒）') ? 'ok' : `MISSING ${texts(tipTree).join('|')}`,
    '| arrow:', flatTip.some(entry => String(entry?.props?.className ?? '').includes('csx-think-arrow')) ? 'ok' : 'MISSING')
}

// User messages: copy + edit actions, and the inline edit box (web flow).
{
  const userMessage = { id: '42', role: 'user', text: '原文', fileItems: [{ id: 'f1', name: 'a.docx', size: 1024, signedPath: '/file?x=1' }] }
  const userRow = MessageRow({ message: userMessage })
  const userActs = flatten(userRow).filter(entry => entry !== null && typeof entry === 'object'
    && entry.props?.className === 'csx-act')
  const labels = userActs.map(entry => entry.props['aria-label']).join(',')
  console.log('user actions:', userActs.length === 2 && labels.includes('复制') && labels.includes('修改') ? 'ok' : `BAD ${labels}`)
  mod.exports.__internals.startEdit(userMessage)
  const editingRow = expandFns(MessageRow({ message: userMessage }))
  const editBox = flatten(editingRow).find(entry => entry?.props?.className === 'csx-editbox')
  const editText = flatten(editingRow).find(entry => entry?.props?.className === 'csx-edit-textarea')
  console.log('edit mode:',
    editBox ? 'ok' : 'MISSING box',
    '| draft:', editText?.props?.value === '原文' ? 'ok' : 'BAD',
    '| buttons:', texts(editingRow).includes('取消') && texts(editingRow).includes('发送') ? 'ok' : 'MISSING')
  mod.exports.__internals.cancelEdit()
  console.log('edit cancel:', chatStore.get().editingId === null ? 'ok' : 'STILL EDITING',
    '| host edit route:', source.includes('editMessageId') ? 'ok' : 'MISSING')
}

// Conversation "..." menu: web items with icons + DSH-style anchored delete confirm.
{
  const internals = mod.exports.__internals
  chatStore.set({
    status: { signedIn: true, chatOrigin: 'https://chat.deepseek.com', user: { id: 'u1', name: 'u1' }, harness: { signedIn: false } },
    sessions: [{ id: 's1', title: '测试会话', pinned: false, updatedAt: Math.floor(Date.now() / 1000) }],
    activeId: null, menuFor: 's1', menuPos: { left: 40, top: 80 }, manageMode: false, selected: [], deleteConfirm: null,
  })
  const menu = expandFns(internals.RowMenu())
  const items = flatten(menu).filter(entry => entry?.props?.role === 'menuitem')
  const labels = items.map(entry => texts(entry).join('')).join('|')
  const icons = items.filter(entry => flatten(entry).some(child => String(child?.props?.className ?? '').split(' ').includes('csx-ico'))).length
  console.log('row menu:',
    items.length === 5 && ['重命名', '置顶', '分享', '多选', '删除'].every(label => labels.includes(label)) ? 'ok' : `BAD ${labels}`,
    '| icons:', icons === 5 ? 'ok' : `BAD ${icons}`,
    '| separator:', flatten(menu).some(entry => entry?.props?.className === 'csx-menu-sep') ? 'ok' : 'MISSING')
  const multi = items.find(entry => texts(entry).join('').includes('多选'))
  multi?.props?.onClick?.()
  console.log('multi-select:', chatStore.get().manageMode === true && chatStore.get().selected.includes('s1') ? 'ok' : 'BAD')
  chatStore.set({ menuFor: 's1', menuPos: { left: 40, top: 80 }, manageMode: false, selected: [], deleteConfirm: null })
  const menu2 = expandFns(internals.RowMenu())
  const del = flatten(menu2).filter(entry => entry?.props?.role === 'menuitem')
    .find(entry => texts(entry).join('').includes('删除'))
  del?.props?.onClick?.()
  const pop = expandFns(internals.DeleteConfirmPopover())
  const popText = texts(pop).join('|')
  const popButtons = flatten(pop).filter(entry => entry?.props?.className === 'csx-del-cancel' || entry?.props?.className === 'csx-del-ok')
  console.log('delete confirm:',
    chatStore.get().deleteConfirm?.title === '删除会话?' ? 'ok' : 'BAD',
    '| anchored:', typeof chatStore.get().deleteConfirm?.left === 'number' && typeof chatStore.get().deleteConfirm?.top === 'number' ? 'ok' : 'MISSING',
    '| buttons:', popText.includes('取消') && popText.includes('删除会话') && popButtons.length === 2 ? 'ok' : `BAD ${popText}`)
  popButtons.find(entry => entry?.props?.className === 'csx-del-cancel')?.props?.onClick?.()
  console.log('delete cancel:', chatStore.get().deleteConfirm === null ? 'ok' : 'STILL OPEN')
  chatStore.set({ menuFor: null, menuPos: null, manageMode: false, selected: [], deleteConfirm: null })
}

// A centered paragraph that only holds a picture must render <img>, not raw markdown.
{
  const blocks = mod.exports.__internals.renderMarkdown('<p align="center">![](data:image/png;base64,AAAA)</p>')
  const wrapper = blocks.find(b => b && b.props && b.props.className === 'csx-md-align-center')
  const inlineImg = JSON.stringify(wrapper ?? null).includes('"type":"img"')
  console.log('inline picture in aligned block:', inlineImg ? 'ok' : 'MISSING')
}

// docx: pictures become data-URL images, w:jc becomes alignment wrappers.
{
  const docx = '<w:document><w:body>'
    + '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>居中标题</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>正文</w:t></w:r><w:r><w:drawing><a:blip r:embed="rId7"/></w:drawing></w:r></w:p>'
    + '<w:tbl><w:tblPr><w:jc w:val="center"/></w:tblPr>'
    + '<w:tr><w:tc><w:r><w:t>A</w:t></w:r></w:tc><w:tc><w:r><w:t>B</w:t></w:r></w:tc></w:tr>'
    + '<w:tr><w:tc><w:r><w:t>1</w:t></w:r></w:tc><w:tc><w:r><w:t>2</w:t></w:r></w:tc></w:tr></w:tbl>'
    + '</w:body></w:document>'
  const md = await docxToMarkdown(docx, async id => (id === 'rId7' ? { dataUrl: 'data:image/png;base64,AAAA', unsupported: '' } : { dataUrl: '', unsupported: '' }))
  const blocks = mod.exports.__internals.renderMarkdown(md)
  const centered = blocks.some(b => b && b.props && b.props.className === 'csx-md-align-center')
  const wrap = blocks.find(b => b && b.props && String(b.props.className || '').includes('csx-md-tablewrap'))
  const img = blocks.some(b => b && b.type === 'img' && String(b.props.src).startsWith('data:image'))
  console.log('docx image:', img ? 'ok' : 'MISSING', '| centered block:', centered ? 'ok' : 'MISSING',
    '| table align:', wrap && wrap.props.className.includes('align-center') ? 'ok' : 'MISSING')
}

// Tables: markdown rows become a real table, docx w:tbl becomes GFM.
{
  const blocks = mod.exports.__internals.renderMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |')
  const wrap = blocks.find(b => b && b.type === 'div' && b.props && b.props.className === 'csx-md-tablewrap')
  const table = wrap && wrap.children.find(c => c && c.type === 'table')
  const thead = table && table.children.find(c => c && c.type === 'thead')
  const tbody = table && table.children.find(c => c && c.type === 'tbody')
  const rows = tbody ? tbody.children.flat(Infinity).filter(c => c && c.type === 'tr').length : 0
  const headRows = thead ? thead.children.flat(Infinity).filter(c => c && c.type === 'tr').length : 0
  console.log('table:', wrap ? 'ok' : 'MISSING', '| thead rows', headRows, '| tbody rows', rows)
}
{
  const xml = '<w:document><w:body><w:p><w:r><w:t>标题</w:t></w:r></w:p>'
    + '<w:tbl><w:tr><w:tc><w:r><w:t>列1</w:t></w:r></w:tc><w:tc><w:r><w:t>列2</w:t></w:r></w:tc></w:tr>'
    + '<w:tr><w:tc><w:r><w:t>a</w:t></w:r></w:tc><w:tc><w:r><w:t>b</w:t></w:r></w:tc></w:tr></w:tbl></w:body></w:document>'
  const md = await mod.exports.__internals.docxToMarkdown(xml, async () => '')
  const ok = md.includes('| 列1 | 列2 |') && md.includes('| --- | --- |') && md.includes('| a | b |')
  console.log('docx table:', ok ? 'ok' : 'FAILED', '|', JSON.stringify(md.slice(0, 60)))
}

// Optional: parse a real .docx and report what survived (REAL_DOCX=/path/to.docx).
if (process.env.REAL_DOCX) {
  const { readFileSync } = await import('node:fs')
  const bytes = readFileSync(process.env.REAL_DOCX)
  const file = new File([bytes], 'report.docx')
  const started = Date.now()
  const md = await mod.exports.__internals.extractDocxText(file)
  const images = (md.match(/!\[\]\(data:image\//g) || []).length
  const vectorNotes = (md.match(/（EMF 矢量图/g) || []).length
  const tooLarge = (md.match(/图片过大/g) || []).length
  const tableLines = (md.match(/^\|/gm) || []).length
  console.log('real docx:', (bytes.length / 1024 / 1024).toFixed(1) + 'MB', '| parsed in', Date.now() - started, 'ms',
    '| chars', md.length, '| bytes', Buffer.byteLength(md, 'utf8'),
    '| images', images, '| emf notes', vectorNotes, '| too-large', tooLarge, '| table lines', tableLines)
}

for (const dispose of effects) dispose()
console.log('styles after dispose:', styleCount)
console.log('ok')
