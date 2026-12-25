/**
 * 一台远程服务器的状态词与网络词——**面板与状态区共用一份**，两处不能各说各话。
 *
 * 版本与网络是这台机器自己的事实：版本取自实例自报（拿不到就写「未知」，不猜），
 * 网络取自出口决定（直连 / 经本机转发），没探测过就写「未探测」。
 */

export type StateTone = 'success' | 'warning' | 'error' | 'info' | 'neutral'

export interface StateLabel {
  label: string
  tone: StateTone
}

const STATE: Record<string, StateLabel> = {
  online: { label: '在线', tone: 'success' },
  starting: { label: '启动中', tone: 'info' },
  provisioning: { label: '安装中', tone: 'info' },
  checking: { label: '检查中', tone: 'info' },
  offline: { label: '已停止', tone: 'neutral' },
  disabled: { label: '已停用', tone: 'neutral' },
  unknown: { label: '未检查', tone: 'neutral' },
  error: { label: '出错', tone: 'error' },
}

/** 未知状态原样显示，不翻译成「没问题」。 */
export function stateLabel(state: string | undefined): StateLabel {
  return STATE[state ?? 'unknown'] ?? { label: state ?? '未知', tone: 'neutral' }
}

/**
 * 操作台阶段轨道用的语义化阶段标签（D5①）：把轮询间隙**观察**到的 rows 状态词
 * 升级为带语义的阶段标签（检查中 / 安装中 / 启动中 / 完成 / 失败）。
 *
 * 已知局限（如实陈述，不是缺陷隐瞒）：阶段序列是客户端在 job 轮询间隙读
 * `status.state` 变化拼出来的**观察法**——1 秒采样间隙内的中间态可能丢步
 * （如 provisioning 直跳 online 时「安装中」不会被记录）；service 的 job 轮询
 * 契约只有 running/done/error，无阶段枚举可上报（改 service 不在本案边界内），
 * 观察法是唯一数据源。
 */
export function phaseLabel(state: string | undefined): string {
  switch (state) {
    case 'checking': return '检查中'
    case 'provisioning': return '安装中'
    case 'starting': return '启动中'
    case 'online': return '完成'
    case 'error': return '失败'
    case 'offline': return '已停止'
    case 'disabled': return '已停用'
    default: return stateLabel(state).label
  }
}

export function networkLabel(egress: { relay: boolean } | undefined | null): string {
  if (!egress) return '未探测'
  return egress.relay ? '经本机转发' : '直连'
}

/** 联网方式策略枚举翻成人话（终审R4#7：界面不再亮 auto/relay/direct 原始值）。 */
export function egressModeLabel(mode: string | undefined): string {
  if (mode === 'auto') return '自动选择'
  if (mode === 'relay') return '强制经本机转发'
  if (mode === 'direct') return '强制直连'
  return mode ?? '未知'
}

/** 兼容档是给远程机器 glibc 挑的包，不是版本号——所以给人看的是它的意思。
 *  终审R4#7：不再夹「node-pty」这类内部组件名。 */
export function tierLabel(tier: string | undefined): string {
  if (!tier) return '未判定'
  if (tier === 'legacy-glibc217') return '旧系统兼容版（终端组件专门重建）'
  if (tier === 'modern') return '常规档'
  return tier
}

/** 状态区用的是 CSS 类，不是 kit 的 tone 名——映射只此一处。
 *  终审R4#6（H5§3.7#17）：info 有自己的 `.oc-info`（status-info 色），不再借用
 *  oc-warn 琥珀——与面板 KitBadge tone=info 同一色系，两表面口径统一。 */
export const TONE_CLASS: Record<StateTone, string> = {
  success: 'oc-ok',
  info: 'oc-info',
  warning: 'oc-warn',
  error: 'oc-err',
  neutral: 'oc-off',
}
