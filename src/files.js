/**
 * 「访问」标签页：把对端的 sftp 目录当作一个文件管理器渲染。
 * 这个模块只做**渲染**与路径文案，不持有会话、不发请求：状态与回调全由 `client.js` 通过 props 传入，
 * 所以它能脱离面板状态单独被探针驱动。
 *
 * 范围由对端权限决定，界面只如实呈现：只读档不出现任何写入口，不给用户一个必定被拒的按钮。
 */
import { createElement } from 'react'
import { T, styles } from './theme.js'
import { fileGlyph, folderGlyph, spinnerGlyph, copyGlyph, checkGlyph, refreshGlyph, navBackGlyph, navForwardGlyph, navUpGlyph, navHomeGlyph } from './icons.js'

const h = createElement

/**
 * 面板里的路径拼接：根 `/` 与盘符根 `C:/` 都不产生双分隔符。
 * @param base - 当前目录（对端口径的路径）
 * @param name - 子项名
 * @returns 拼接后的路径
 */
export function fmJoin(base, name) {
  const dir = String(base ?? '')
  const part = String(name ?? '')
  if (dir === '') return part
  return /\/$/u.test(dir) ? `${dir}${part}` : `${dir}/${part}`
}

/** 文件大小：目录不显示大小，文件按预览同一套口径缩放。 */
function sizeText(entry) {
  if (entry?.directory === true) return ''
  const size = Number(entry?.size ?? 0)
  return Number.isFinite(size) && size >= 0 ? formatBytesOf(size) : ''
}

/** 与 `preview.js` 的字节口径一致（这里不 import 它，避免把预览引擎拖进这条渲染路径）。 */
function formatBytesOf(bytes) {
  const value = Number(bytes ?? 0)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let at = 0
  let left = value
  while (left >= 1024 && at < units.length - 1) {
    left /= 1024
    at += 1
  }
  return at === 0 ? `${Math.round(left)} B` : `${left >= 100 ? Math.round(left) : left.toFixed(1)} ${units[at]}`
}

/** 修改时间：本地时区到分钟；没有时间戳就留空。 */
export function fmTimeText(value) {
  const stamp = Number(value ?? 0)
  if (!Number.isFinite(stamp) || stamp <= 0) return ''
  const date = new Date(stamp)
  const pad = (part) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 面包屑分隔：12px chevron，比一个「›」字符清楚得多。 */
function crumbSeparatorGlyph() {
  return h('svg', {
    width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', strokeWidth: 1.5,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
    style: fmStyles.crumbSeparator,
  }, h('path', { d: 'M6.5 4L10.5 8L6.5 12', stroke: 'currentColor' }))
}

/**
 * 面包屑层级：面板自己维护的栈（第 0 层就是工作目录），不比对任何路径字符串。
 * @param fm - 面板状态
 * @returns 逐层 `{ label, target }`
 */
function crumbStackOf(fm) {
  return Array.isArray(fm?.crumbs) ? fm.crumbs : []
}

/**
 * 面板某个目录在对端的绝对路径：虚拟根 `/` 换成对端工作区的真实目录。
 * 拿来给「复制路径」用，也拿来给面包屑每一层做悬停提示。
 * @param fm - 面板状态（`path` 是虚拟路径，`home` 是 `/` 对应的真实目录）
 * @param path - 要换算的虚拟路径；省略时用面板当前目录
 * @returns 绝对路径；拿不到 `home` 时退回虚拟路径
 */
export function absolutePathOf(fm, path = String(fm?.path ?? '')) {
  const virtual = String(path ?? '')
  if (/^[A-Za-z]:/u.test(virtual)) return virtual.replace(/\//gu, '\\')
  const home = String(fm?.home ?? '')
  if (home === '') return virtual
  const sep = home.includes('\\') ? '\\' : '/'
  const tail = virtual.split('/').filter(Boolean).join(sep)
  const root = home.replace(/[\\/]+$/u, '')
  return tail === '' ? root : `${root}${sep}${tail}`
}

/** 面包屑单层：截断条件一致，只有「可点」与「当前层加粗」的差别。 */
const CRUMB_BASE = {
  padding: '2px 5px', border: 'none', background: 'transparent', fontFamily: 'inherit',
  fontSize: 13, lineHeight: '20px', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
}

const fmStyles = {
  root: { display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0, height: '100%', width: '100%' },
  toolButton: {
    boxSizing: 'border-box', height: 28, padding: '0 10px', borderRadius: 8, cursor: 'pointer',
    border: '1px solid var(--dsh-border, #d8d8d8)', background: 'transparent', fontSize: 13, color: T.pri,
  },
  crumbs: { display: 'flex', alignItems: 'center', flexWrap: 'nowrap', gap: 2, fontSize: 13, lineHeight: '20px', color: T.sec, minWidth: 0, flex: '0 1 auto', maxWidth: '50%' },
  /** 面包屑整行：左边可点的层级，右边复制与刷新图标，整行铺满。 */
  crumbRow: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, alignSelf: 'stretch' },
  /** 面包屑本体：按内容排布，一层都不压缩（名字必须完整），整行超出部分由外层裁掉。 */
  crumbLine: {
    display: 'flex', alignItems: 'center', flexWrap: 'nowrap', gap: 2,
    flex: '0 1 auto', minWidth: 0, overflow: 'hidden',
  },
  /** 图标按钮（刷新）：28×28 贴底、悬停浅底，和「复制路径」同一手感。 */
  iconButton: {
    boxSizing: 'border-box', width: 28, height: 28, flexShrink: 0, display: 'inline-flex', alignItems: 'center',
    justifyContent: 'center', padding: 0, borderRadius: 8, border: 'none', background: 'transparent',
    color: T.sec, cursor: 'pointer',
  },
  crumb: { ...CRUMB_BASE, borderRadius: 6, cursor: 'pointer', color: T.sec },
  crumbCurrent: { ...CRUMB_BASE, fontWeight: 600, color: T.pri },
  /** 面包屑左侧的导航组：后退 / 前进 / 上一级 / 工作目录，尺寸照资源管理器那排。 */
  navGroup: { display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 },
  navButton: {
    boxSizing: 'border-box', width: 26, height: 26, flexShrink: 0, display: 'inline-flex', alignItems: 'center',
    justifyContent: 'center', padding: 0, borderRadius: 6, border: 'none', background: 'transparent',
    color: T.pri, cursor: 'pointer', transition: 'background 120ms ease',
  },
  /** 「复制路径」小图标：贴着面包屑行右端，常态透明、悬停浅底。 */
  copyPathButton: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none',
    width: 22, height: 22, padding: 0, border: 'none', borderRadius: 6, background: 'transparent',
    color: T.ter, cursor: 'pointer',
  },
  crumbSeparator: { display: 'block', flex: 'none', color: T.ter, margin: '0 1px' },
  body: {
    flex: 1, minHeight: 0, overflow: 'auto', border: '1px solid var(--dsh-border-weak, #f0f0f0)', borderRadius: 8,
    /* 右侧留白：表格一直铺到滚动条，大小与时间贴着边缘太挤，这里让出 10px。 */
    paddingRight: 10,
  },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 13 },
  /**
   * 表头压灰用文字颜色，不用 `opacity`：`opacity` 会把背景一起做半透明，
   * 滚到表头下面的一行就会从背景里透出来。
   */
  head: {
    textAlign: 'left', fontWeight: 500, fontSize: 12, padding: '8px 10px', color: T.ter,
    borderBottom: '1px solid var(--dsh-border-weak, #f0f0f0)', position: 'sticky', top: 0, zIndex: 1,
    background: 'var(--dsw-alias-bg-layer-2, #fff)',
  },
  row: { borderBottom: '1px solid var(--dsh-border-weak, #f4f4f4)' },
  nameCell: { padding: '6px 10px', minWidth: 0, width: '100%' },
  metaCell: { padding: '6px 10px', whiteSpace: 'nowrap', fontSize: 12.5, opacity: 0.7 },
  rowName: { display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, width: '100%' },
  iconSlot: { display: 'inline-flex', flex: 'none', color: T.ter },
  linkName: {
    minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer',
    border: 'none', background: 'transparent', padding: 0, font: 'inherit', color: 'inherit', textAlign: 'left',
  },
  empty: {
    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8,
    padding: '48px 24px', fontSize: 13, color: T.sec,
  },
  footer: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
}

/** 权限 → 一句话与颜色：底栏徽标用这套说法。 */
function accessOf(fm) {
  if (fm.access === 'readonly') return { label: '仅可查看', color: '#8a8a8a' }
  if (fm.access === 'full') return { label: '可读写 · 完全', color: '#1a7f37' }
  return { label: '可读写 · 工作区内', color: '#1a7f37' }
}

/**
 * 名字的 hover 下划线：浏览器 `:hover` 那条规则由 `client.js` 注入，这里再直接写一次内联样式，
 * 两条互为兜底（谁先到都一样）。`persistent` 为真表示「正在预览的那一项」，离开也保持点亮。
 * 线型用 `underline dotted` + 1px 粗细：比默认虚线更细密。
 * @param node - 名字 `<button>`
 * @param on - 指针进入为 `true`，离开为 `false`
 * @param persistent - 该项是否被右侧预览长期选中
 */
function toggleLinkUnderline(node, on, persistent) {
  const style = node?.style
  if (style === undefined || style === null) return
  const show = on === true || persistent === true
  style.textDecoration = show ? 'underline dotted' : ''
  style.textDecorationThickness = show ? '1px' : ''
  style.textUnderlineOffset = show ? '2px' : ''
}

/**
 * 渲染「访问」标签页。
 * @param props - `{ fm, actions, previewPath, copiedPath }`：`fm` 是面板状态，`actions` 提供全部交互回调
 * （见 `client.js` 的 `renderPeerFiles`），`previewPath` 是右侧正在预览的那一份（名字保持下划线），
 * `copiedPath` 是刚被复制的那条绝对路径（复制图标短暂变成对勾）。
 * @returns 面板节点；`fm` 为空时给一个「点一下连接」的空态。
 */
export function FilesPanel({ fm, actions, previewPath = '', copiedPath = '' }) {
  if (fm === null) {
    return h('div', { style: fmStyles.empty },
      h('div', null, '还没有连上这个节点的文件。'),
      h('button', { style: fmStyles.toolButton, onClick: actions.onRetry }, '连接'),
    )
  }
  const ready = fm.phase === 'ready'
  const connecting = fm.phase === 'connecting'
  const writable = fm.writable === true
  const busy = fm.busy !== ''
  const access = accessOf(fm)
  /* 工作目录只有一个来源：`fm.home`（打开面板时定下的那个目录）。 */
  const items = ready ? crumbStackOf(fm) : []

  /* 刷新是图标按钮，和面包屑同一行、贴在右端。 */
  const refreshButton = ready
    ? h('button', {
        style: { ...fmStyles.iconButton, opacity: fm.loading ? 0.45 : 1, cursor: fm.loading || busy ? 'default' : 'pointer' },
        title: '刷新',
        'aria-label': '刷新',
        disabled: fm.loading || busy,
        onMouseEnter: (event) => { if (!fm.loading && !busy) event.currentTarget.style.background = T.hover },
        onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
        onClick: actions.onRefresh,
      }, fm.loading ? spinnerGlyph(14) : refreshGlyph(14))
    : null

  /* 导航组：后退 / 前进 / 上一级 / 回到工作目录，次序照资源管理器那排。
     历史是面板自己记的路径栈（`fm.history` + `fm.historyAt`），到头的按钮置灰。 */
  const history = Array.isArray(fm.history) ? fm.history : []
  const historyAt = Number.isInteger(fm.historyAt) ? fm.historyAt : -1
  const canBack = historyAt > 0
  const canForward = historyAt >= 0 && historyAt < history.length - 1
  const atHome = typeof fm.home === 'string' && fm.home !== '' && String(fm.path) === fm.home
  /* 盘符根再往上就是虚拟根，没有意义，也保持「资源管理器到顶置灰」的手感。 */
  const atDriveRoot = /^[A-Za-z]:\/?$/u.test(String(fm.path ?? ''))
  /* 工作区内不能跳出访问根，所以非完全权限下到根就禁用「上一级」；完全权限可以一路往上，盘符根为止。 */
  const canUp = fm.parent !== '' && !(fm.access === 'full' && atDriveRoot) && (fm.access === 'full' || !atHome)
  const canHome = typeof fm.home === 'string' && fm.home !== '' && !atHome

  const navButton = (label, disabled, glyph, onClick) => h('button', {
    style: { ...fmStyles.navButton, opacity: disabled ? 0.35 : 1, cursor: disabled ? 'default' : 'pointer' },
    title: label,
    'aria-label': label,
    disabled,
    onMouseEnter: (event) => { if (!disabled) event.currentTarget.style.background = T.hover },
    onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
    onClick: disabled ? undefined : onClick,
  }, glyph)

  const navGroup = ready
    ? h('div', { style: fmStyles.navGroup },
        navButton('后退', !canBack, navBackGlyph(), actions.onBack),
        navButton('前进', !canForward, navForwardGlyph(), actions.onForward),
        navButton('上一级', !canUp, navUpGlyph(), actions.onUp),
        navButton('回到工作目录', !canHome, navHomeGlyph(), actions.onHome),
      )
    : null

  const absolutePath = absolutePathOf(fm)
  const copiedNow = typeof copiedPath === 'string' && copiedPath !== '' && copiedPath === absolutePath

  /* 整行：左端是导航组 + 可点的面包屑（根 = 工作目录），右端是刷新图标。 */
  const crumbs = ready
    ? h('div', { style: fmStyles.crumbRow },
        navGroup,
        h('div', { style: fmStyles.crumbs },
          items.length === 0
            ? h('span', { style: { ...styles.muted, padding: '2px 0' } }, '—')
            : h('span', { style: fmStyles.crumbLine },
                /* 根只是个箭头：后面每段都是可点的层级，整条最多占一半宽度，超出省略。 */
                crumbSeparatorGlyph(),
                items.map((item, index) => {
                  const current = index === items.length - 1
                  return h('span', { key: `${index}:${item.target}`, style: { display: 'inline-flex', alignItems: 'center', minWidth: 0, flexShrink: 0 } },
                    index === 0 ? null : crumbSeparatorGlyph(),
                    /* 当前这一层是「你在哪」，不是可点的跳转：只加粗、不挂点击。
                       `title` 给的是这一层在对端的真实绝对路径，悬停就能照着去对端敲。 */
                    current
                      ? h('span', { style: fmStyles.crumbCurrent, title: absolutePathOf(fm, item.target) }, item.label)
                      : h('button', {
                          style: fmStyles.crumb,
                          title: absolutePathOf(fm, item.target),
                          'aria-label': item.label,
                          onClick: () => actions.onCrumb(index),
                        }, item.label),
                  )
                }),
              ),
          /* 复制当前目录的对端绝对路径（粘贴出去就能在对端直接用）；紧跟在面包屑后面。 */
          h('button', {
            style: fmStyles.copyPathButton,
            title: '复制绝对路径',
            'aria-label': '复制绝对路径',
            onMouseEnter: (event) => { event.currentTarget.style.background = T.hover },
            onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
            onClick: () => { if (absolutePath !== '') actions.onCopyPath(absolutePath) },
          }, copiedNow ? checkGlyph(14) : copyGlyph(14)),
        ),
        h('div', { style: { flex: '1 1 auto' } }),
        refreshButton,
      )
    : null

  const entries = fm.entries ?? []
  /** 行内名字：目录进下一层、文件进右侧预览，只有点击与常亮条件不同。 */
  const linkName = (entry, onClick, persistent) => h('button', {
    className: 'rp-file-link',
    'data-rp-file-link': '',
    style: persistent
      ? { ...fmStyles.linkName, textDecoration: 'underline dotted', textDecorationThickness: 1, textUnderlineOffset: 2 }
      : fmStyles.linkName,
    title: entry.name,
    onMouseEnter: (event) => toggleLinkUnderline(event?.currentTarget, true, persistent),
    onMouseLeave: (event) => toggleLinkUnderline(event?.currentTarget, false, persistent),
    onClick,
  }, entry.name)

  const rows = entries.map((entry) => h('tr', {
    key: entry.path,
    style: fmStyles.row,
  },
    h('td', { style: fmStyles.nameCell },
      h('span', { style: fmStyles.rowName },
        h('span', { style: fmStyles.iconSlot }, entry.directory === true ? folderGlyph(14) : fileGlyph(14)),
        entry.directory === true
          ? linkName(entry, () => actions.onEnter(entry), false)
          : linkName(entry, () => actions.onPreview(entry), previewPath === entry.path),
      ),
    ),
    h('td', { style: fmStyles.metaCell }, sizeText(entry)),
    h('td', { style: fmStyles.metaCell }, fmTimeText(entry.mtime)),
  ))

  const body = connecting
    ? h('div', { style: fmStyles.empty }, h('span', { style: styles.buttonBusy }, spinnerGlyph(14), '正在连接…'))
    : fm.phase === 'failed'
      ? h('div', { style: fmStyles.empty },
          h('div', { style: styles.error }, fm.error === '' ? '连接没有建立' : fm.error),
          h('div', { style: styles.gatewayHint }, '对端要在那边把「远程访问」开关打开，这边才能连进来。'),
          h('button', { style: fmStyles.toolButton, onClick: actions.onRetry }, '重试'),
        )
      : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
            fm.error === '' ? null : h('div', { style: styles.error }, fm.error),
            entries.length === 0 && !fm.loading
              ? h('div', { style: fmStyles.empty }, fm.total === 0 ? '这个目录是空的。' : '没有读到条目。')
              : h('table', { style: fmStyles.table },
                  h('thead', { style: { background: 'var(--dsw-alias-bg-layer-2, #fff)' } }, h('tr', null,
                    h('th', { style: fmStyles.head }, '名称'),
                    h('th', { style: { ...fmStyles.head, width: 96 } }, '大小'),
                    h('th', { style: { ...fmStyles.head, width: 140 } }, '修改时间'),
                  )),
                  h('tbody', null, rows),
                ),
            fm.loading ? h('div', { style: { ...styles.muted, padding: '10px 2px' } }, '正在读取…') : null,
            fm.truncated ? h('div', { style: { ...styles.muted, padding: '10px 2px' } }, `只列出了前 ${entries.length} 项。`) : null,
          )

  const footer = h('div', { style: fmStyles.footer },
    h('span', { style: styles.muted },
      ready ? `${fm.total} 项${items.length === 0 ? '' : ` · ${items.map((item) => item.label).join(' / ')}`}` : ''),
    h('div', { style: { flex: 1 } }),
    h('span', { style: { ...styles.sshBadge, color: access.color } }, h('span', { style: styles.sshDot }), access.label),
    writable ? null : h('span', { style: styles.gatewayHint }, '对端设成「仅可查看」：这里只能浏览和下载'),
  )

  return h('div', { style: fmStyles.root },
    crumbs,
    h('div', { style: fmStyles.body }, body),
    footer,
  )
}
