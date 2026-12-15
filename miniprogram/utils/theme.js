// ── 全局主题：缺省 = 缪斯 ──
// 壁纸与消息风格的唯一读取口。存储为空（新装 / 老用户没改过）一律按缪斯处理，
// 用户在设置页主动选「简约」才会写入 simple 标记。
//
// chat_wallpaper   { type: 'preset', id } | { type: 'custom', path }
// chat_card_style  '1' = 精致（卡片，缺省），'0' = 简洁

const MUSE = 'muse'
const SIMPLE = 'simple' // 原「默认」白底主题，现在是一个显式预设

const PRESET_WALLPAPERS = [
  { id: 'muse', name: '缪斯' },
  { id: 'simple', name: '简约' },
  { id: 'paper', name: '纸张' },
  { id: 'misty', name: '薄雾' },
  { id: 'peach', name: '蜜桃' },
  { id: 'night', name: '暗夜' },
]

function readWallpaper() {
  try {
    const wp = wx.getStorageSync('chat_wallpaper')
    if (wp && wp.type === 'preset' && wp.id) return wp
    if (wp && wp.type === 'custom' && wp.path) return wp
  } catch {}
  // 没设置过 → 缪斯
  return { type: 'preset', id: MUSE }
}

function readCardStyle() {
  try {
    // 缺省即「精致」（卡片）。老版本「简洁」存的是 ''（和「没存过」撞同一个值），
    // 新版本「简洁」存 '0'。这里：没存过 → 精致；'0' 或老的 '' → 简洁；'1' → 精致。
    // 注意 getStorageSync 对不存在的 key 返回 ''，所以用 keys 区分「没存过」和「存了空」。
    const keys = wx.getStorageInfoSync().keys || []
    if (keys.indexOf('chat_card_style') < 0) return true
    return wx.getStorageSync('chat_card_style') === '1'
  } catch {}
  return true
}

// 当前是否缪斯：预设 id === muse。自定义壁纸 / 其他预设 / 简约都不是
function isMuse(wp) {
  const w = wp || readWallpaper()
  return w.type === 'preset' && w.id === MUSE
}

// chat / index 页根节点用的壁纸 class（simple 没有专属皮肤，走空 class）
function wallpaperClass(wp) {
  const w = wp || readWallpaper()
  if (w.type !== 'preset') return ''
  return w.id === SIMPLE ? '' : w.id
}

// 设置页显示用
function presetName(id) {
  const p = PRESET_WALLPAPERS.find((i) => i.id === id)
  return p ? p.name : id
}

module.exports = {
  MUSE,
  SIMPLE,
  PRESET_WALLPAPERS,
  readWallpaper,
  readCardStyle,
  isMuse,
  wallpaperClass,
  presetName,
}
