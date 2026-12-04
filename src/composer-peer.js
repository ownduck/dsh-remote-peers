/**
 * 会话输入框里的「节点」入口，以及 `@` 候选里的「远程节点」组，还有发出去之后那颗 chip 的还原。
 *
 * 两处产物是同一个 reference chip（`source: 'remote-peers'`），提交时序列化成
 * `@node:[显示名][节点id]`：前缀让模型一眼认出这是节点，两对方括号给出显式边界，
 * id 让重名与改名不再影响解析。转录区由本文件注册的 user-text 规则还原成 chip，不露原文。
 */
import { createElement, useEffect, useRef, useState } from 'react'
import { styles } from './theme.js'
import { caretDownGlyph, monitorGlyph } from './icons.js'

const h = createElement

/** chip 的来源标识：模型侧/表单侧认这一串，不是节点 id。 */
export const PEER_CHIP_SOURCE = 'remote-peers'

/** user-text 规则 id，同时也是转录区那颗 chip 的 slot key。 */
export const PEER_RULE_ID = 'remote-node'

/**
 * 新约定：`@node:[名字][节点id]`，两对方括号给出显式边界，id 缺失时省掉第二对。
 * 末尾的 NBSP 与技能专家的 `@expert:名字\u00A0` 同口径：chip 之后留一个不可见分隔，
 * 免得和紧随其后的正文贴在一起（边界本身已由 `]` 保证，NBSP 只管间距）。
 */
export const peerChipText = (name, id) => {
  const label = String(name ?? '').trim().replace(/^@+/u, '').replace(/^node:/iu, '').replace(/[\[\]]/gu, '')
  const ref = String(id ?? '').trim().replace(/[\[\]\s]/gu, '')
  return (ref === '' ? `@node:[${label}]` : `@node:[${label}][${ref}]`) + '\u00A0'
}

/** 构造插入用的 chip。`ref` 存节点 id，显示名只进 label 与序列化文本。 */
export function buildPeerChip(peer, name) {
  return {
    source: PEER_CHIP_SOURCE,
    ref: String(peer?.id ?? ''),
    label: String(name ?? ''),
    appearance: 'session',
    clipboardText: peerChipText(name, peer?.id),
  }
}

/**
 * 转录区里的节点提及：先认带 id 的 `@node:[名字][id]`，再认只有名字的 `@node:[名字]`。
 * 带 id 的分支必须排在前面，否则 `[名字][id]` 会被只有名字的分支在第一个 `]` 处截断，id 丢掉。
 * @param text - 消息原文
 * @param from - 从哪个下标开始找
 * @returns 命中的提及节点，没有则 undefined
 */
export function matchNodeReference(text, from) {
  const source = String(text ?? '')
  const tagged = /@node:\[([^\]\n]*)\]\[([^\]\s]+)\]/uy
  const named = /@node:\[([^\]\n]*)\]/uy
  const rules = [
    [tagged, (m) => ({ label: m[1], ref: m[2] })],
    [named, (m) => ({ label: m[1], ref: '' })],
  ]
  for (let start = source.indexOf('@', from); start >= 0; start = source.indexOf('@', start + 1)) {
    for (const [pattern, data] of rules) {
      pattern.lastIndex = start
      const hit = pattern.exec(source)
      if (hit === null) continue
      return { id: PEER_RULE_ID, start, end: start + hit[0].length, data: data(hit) }
    }
  }
  return undefined
}

/**
 * 把这条规则注册给转录区的 user-text 解析器：发出去的消息才会被还原成 chip。
 * @param ctx - 插件根上下文；`uiConversation` 没就绪时只跳过这一半
 * @returns 释放器
 */
export function registerPeerText(ctx) {
  const conversation = ctx.get('uiConversation')
  if (typeof conversation?.userText?.register !== 'function') return () => {}
  try {
    const dispose = conversation.userText.register({
      id: PEER_RULE_ID,
      order: 11,
      match: (text, from) => matchNodeReference(text, from),
    })
    return () => {
      try { dispose?.() } catch { /* 上一份已经失效 */ }
    }
  } catch (failure) {
    console.warn('remote-peers: 注册节点提及规则失败', failure)
    return () => {}
  }
}

/** 当前会话的输入壳：会话作用域 ctx → `conversation.input.for`。 */
function currentShell(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (sessions === undefined) return undefined
  const id = sessionId ?? sessions.list?.getSnapshot?.().current
  if (id === undefined) return undefined
  const actx = sessions.scope?.(id) ?? sessions.binding?.(id)?.ctx
  const conversation = actx?.get('conversation')
  if (conversation === undefined) return undefined
  try {
    return conversation.input.for(actx)
  } catch {
    return undefined
  }
}

/**
 * 把节点 chip 插在光标处（有选区就替换选区），和在输入框里打 `@` 再选节点同效。
 * @param ctx - 插件根上下文。
 * @param peer - 选中的节点。
 * @param name - 该节点的显示名（备注优先）。
 * @param sessionId - 槽给的会话 id，缺省按当前会话。
 * @returns 是否插入成功；失败时调用方保留原手势。
 */
export function insertPeerChip(ctx, peer, name, sessionId) {
  const shell = currentShell(ctx, sessionId)
  if (shell === undefined) return false
  try {
    /* 光标处的 span：`actions.captureInsertion` 就是「当前选区 + 当前 revision」，和打字时的位置一致。 */
    const span = shell.actions?.captureInsertion?.() ?? { ...shell.caretSpan(), draftRev: shell.snapshot.draftRev }
    shell.insertReference(buildPeerChip(peer, name), span)
    shell.focus?.()
    return true
  } catch {
    return false
  }
}

const wrapStyle = { position: 'relative', display: 'inline-flex', alignItems: 'center' }

/** 与技能专家那颗胶囊同一副骨架：1px 细边、layer-1 底、28px 高、12px 字。 */
const triggerStyle = (active) => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  boxSizing: 'border-box',
  height: 28,
  padding: '0 10px 0 8px',
  border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, CanvasText 12%, transparent))',
  borderRadius: 999,
  background: active
    ? 'var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 6%, transparent))'
    : 'var(--dsw-alias-bg-layer-1, color-mix(in srgb, CanvasText 3%, transparent))',
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  font: 'inherit',
  fontSize: 12,
  fontWeight: 500,
  lineHeight: 1,
  cursor: 'pointer',
})

/** 面板：向上弹、不透明 layer-2、16px 圆角、6px 内边距，和输入框里已有的发现浮层同一套。 */
const menuStyle = {
  position: 'absolute',
  bottom: 'calc(100% + 6px)',
  left: 0,
  zIndex: 10000,
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  width: 300,
  maxWidth: 'min(300px, calc(100vw - 24px))',
  maxHeight: 360,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  padding: 6,
  borderRadius: 'var(--dsw-radius-panel, 16px)',
  background: 'var(--dsw-alias-bg-layer-2, Canvas)',
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  boxShadow: 'var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,0.18))',
}

const rowStyle = (hovered) => ({
  display: 'flex',
  alignItems: 'center',
  boxSizing: 'border-box',
  width: '100%',
  gap: 10,
  padding: '8px 10px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  background: hovered ? 'var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, CanvasText 6%, transparent))' : 'transparent',
  color: 'inherit',
  textAlign: 'left',
  font: 'inherit',
  fontSize: 13,
  lineHeight: '1.4',
  cursor: 'pointer',
  transition: 'background 100ms ease',
})

const avatarStyle = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  justifyContent: 'center',
  width: 24,
  height: 24,
  borderRadius: 999,
  background: 'var(--dsw-alias-bg-layer-2, color-mix(in srgb, CanvasText 6%, transparent))',
  color: 'var(--dsw-alias-menu-icon, #6f7377)',
}

const metaStyle = {
  display: 'block',
  marginTop: 2,
  fontSize: 11,
  lineHeight: '15px',
  color: 'var(--dsw-alias-label-tertiary, color-mix(in srgb, CanvasText 45%, transparent))',
}

/** 节点名一行，长名字省略而不是把面板撑破。 */
const nameStyle = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontWeight: 500,
}

/**
 * 输入框工具行里的节点选择器：一颗胶囊 + 向上的节点列表。
 * 选一个就把该节点的 chip 插进草稿，等价于在输入框里打 `@` 再选它。
 * @param props - `snapshot`/`subscribe` 取当前连接方式下的节点，`onPick` 负责插入。
 */
export function PeerNodeButton(props) {
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState(false)
  const [state, setState] = useState(() => props.snapshot())
  const [hoveredRow, setHoveredRow] = useState('')
  const wrapRef = useRef(null)

  useEffect(() => props.subscribe(() => setState(props.snapshot())), [props.subscribe])

  useEffect(() => {
    if (!open) return undefined
    /** 指针落在菜单外就收起；和原生 composer 的 popover 一致，不拦截编辑区的手势。 */
    const onPointer = (event) => {
      const target = event.target
      if (wrapRef.current?.contains?.(target) === true) return
      setOpen(false)
    }
    const onKey = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const peers = Array.isArray(state?.peers) ? state.peers : []

  return h('div', { style: wrapStyle, ref: wrapRef },
    h('button', {
      type: 'button',
      'aria-label': '节点',
      'aria-haspopup': 'listbox',
      'aria-expanded': open,
      title: '选择远程节点',
      style: triggerStyle(hover || open),
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      onClick: () => setOpen(!open),
    },
      h('span', { style: { display: 'inline-flex', flex: 'none' } }, monitorGlyph(14)),
      h('span', null, '节点'),
      h('span', {
        style: { display: 'inline-flex', flex: 'none', color: 'var(--dsw-alias-label-tertiary, rgba(0,0,0,0.45))' },
      }, caretDownGlyph()),
    ),
    open === true ? h('div', { style: menuStyle, role: 'listbox', 'aria-label': '远程节点' },
      peers.length === 0
        ? h('p', { style: { ...styles.muted, margin: 0, padding: '8px 10px' } }, '暂无可用节点')
        : peers.map((peer) => h('button', {
          type: 'button',
          role: 'option',
          key: String(peer?.id ?? ''),
          style: rowStyle(hoveredRow === String(peer?.id ?? '')),
          onMouseEnter: () => setHoveredRow(String(peer?.id ?? '')),
          onMouseLeave: () => setHoveredRow(''),
          onClick: () => {
            if (props.onPick(peer) === false) return
            setOpen(false)
          },
        },
          h('span', { style: avatarStyle, 'aria-hidden': 'true' }, monitorGlyph(14)),
          h('span', { style: nameStyle },
            props.displayName(peer),
            h('span', { style: metaStyle }, `${props.modeName(peer)} · ${props.machineOf(peer)}`),
          ),
        )),
    ) : null,
  )
}

/**
 * 注册两处入口：`@` 的「远程节点」组，以及输入框工具行的节点选择器。
 * @param ctx - 插件根上下文（需要 `slots`；`inputTriggers` 缺失时只跳过 `@` 那一半）。
 * @param adapter - 节点快照、订阅与显示名口径，全部由插件主体提供。
 * @returns 释放器；热更新重跑 apply 前先调用。
 */
export function registerPeerComposer(ctx, adapter) {
  const disposers = []
  const candidatesOf = (query) => {
    const needle = String(query ?? '').toLowerCase()
    return (adapter.snapshot().peers ?? [])
      .filter((peer) => peer?.id !== undefined)
      .filter((peer) => {
        if (needle === '') return true
        const name = adapter.displayName(peer)
        return `${name}\n${adapter.machineOf(peer)}\n${String(peer.id)}`.toLowerCase().includes(needle)
      })
  }

  const triggers = ctx.get('inputTriggers')
  if (triggers !== undefined && typeof triggers.registerSource === 'function') {
    try {
      disposers.push(triggers.registerSource({
        trigger: '@',
        name: PEER_CHIP_SOURCE,
        order: 210,
        showGroupTitle: false,
        candidates(_session, req) {
          if (req?.signal?.aborted === true) return Promise.resolve([])
          return Promise.resolve(candidatesOf(req?.query).map((peer) => ({
            name: adapter.displayName(peer),
            label: adapter.displayName(peer),
            description: `${adapter.modeName(peer)} · ${adapter.machineOf(peer)}`,
            hint: String(peer.id),
            value: String(peer.id),
            section: '远程节点',
          })))
        },
        onPick(pick) {
          const peerId = String(pick?.candidate?.value ?? pick?.candidate?.hint ?? '')
          const peer = (adapter.snapshot().peers ?? []).find((row) => String(row?.id) === peerId)
          if (peer === undefined) return undefined
          return { insert: buildPeerChip(peer, adapter.displayName(peer)) }
        },
        lexicon() {
          return (adapter.snapshot().peers ?? []).map((peer) => adapter.displayName(peer))
        },
        subscribeLexicon(_session, listener) {
          return adapter.subscribe(listener)
        },
        codec: {
          clipboardText(ref) {
            const peer = (adapter.snapshot().peers ?? []).find((row) => String(row?.id) === String(ref))
            return peerChipText(peer === undefined ? '已移除节点' : adapter.displayName(peer), ref)
          },
          serialize(ref) {
            const peer = (adapter.snapshot().peers ?? []).find((row) => String(row?.id) === String(ref))
            return Promise.resolve(peerChipText(peer === undefined ? '已移除节点' : adapter.displayName(peer), ref))
          },
        },
      }))
    } catch (failure) {
      console.warn('remote-peers: 注册 @ 节点来源失败', failure)
    }
  }

  try {
    disposers.push(ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
      name: 'conversation.input.left',
      id: PEER_CHIP_SOURCE,
      order: 2,
      inject: (sessionId) => ({ sessionId }),
    }, (props) => h(PeerNodeButton, {
      ...props,
      snapshot: adapter.snapshot,
      subscribe: adapter.subscribe,
      displayName: adapter.displayName,
      modeName: adapter.modeName,
      machineOf: adapter.machineOf,
      onPick: (peer) => insertPeerChip(ctx, peer, adapter.displayName(peer), props.sessionId),
    }))))
  } catch (failure) {
    console.warn('remote-peers: 注册输入框节点入口失败', failure)
  }

  return () => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* 已经释放过 */ }
    }
  }
}
