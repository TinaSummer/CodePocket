// ── 全局主题：缺省 = 缪斯 ──
// 外观与壁纸的唯一读取口。
//
// 缪斯是全局外观（列表 / 设置 / 对话三页同一套），不再跟壁纸绑定：
//   chat_muse_off     显式关掉缪斯才存 '1'（老用户选过非缪斯壁纸 / 自定义壁纸时迁移写入）
// 没存过 → 缪斯开。关掉缪斯后壁纸只是对话页背景，列表 / 设置页回原来的白底。
//
// chat_wallpaper   { type: 'preset', id } | { type: 'custom', path }
// chat_card_style  '1' = 精致（卡片，缺省），'0' = 简洁
//
// 暗夜（night）是缪斯下的深色变体：壁纸选暗夜时三页一起变深色（根节点挂 muse + night）。

const MUSE = 'muse'
const SIMPLE = 'simple' // 原白底主题（缪斯关掉后的样子）
const NIGHT = 'night'

const PRESET_WALLPAPERS = [
  { id: 'muse', name: '缪斯' },
  { id: 'night', name: '暗夜' },
  { id: 'simple', name: '简约' },
  { id: 'paper', name: '纸张' },
  { id: 'misty', name: '薄雾' },
  { id: 'peach', name: '蜜桃' },
]

const MUSE_OFF_KEY = 'chat_muse_off'

function storageKeys() {
  try { return wx.getStorageInfoSync().keys || [] } catch { return [] }
}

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
    const keys = storageKeys()
    if (keys.indexOf('chat_card_style') < 0) return true
    return wx.getStorageSync('chat_card_style') === '1'
  } catch {}
  return true
}

// 缪斯是否开启（全局外观）。老用户没存 chat_muse_off 但壁纸选过别的：
// 视为关掉（否则升级后列表 / 设置页突然换皮）。暗夜壁纸视为缪斯开。
function readMuse() {
  try {
    const keys = storageKeys()
    if (keys.indexOf(MUSE_OFF_KEY) >= 0) return wx.getStorageSync(MUSE_OFF_KEY) !== '1'
    if (keys.indexOf('chat_wallpaper') < 0) return true
    const wp = wx.getStorageSync('chat_wallpaper')
    return wp && wp.type === 'preset' && (wp.id === MUSE || wp.id === NIGHT)
  } catch {}
  return true
}

function setMuse(on) {
  try { wx.setStorageSync(MUSE_OFF_KEY, on ? '0' : '1') } catch {}
}

// 当前是否缪斯。传 wp 时按该壁纸判断（设置页点选预览用）；不传读全局开关。
function isMuse(wp) {
  if (wp !== undefined) {
    if (wp === null || wp === '') return true
    return wp.type === 'preset' && (wp.id === MUSE || wp.id === NIGHT)
  }
  return readMuse()
}

function isNight(wp) {
  const w = wp === undefined ? readWallpaper() : wp
  if (!w || w.type !== 'preset' || w.id !== NIGHT) return false
  return wp !== undefined || readMuse()
}

// 对话页根节点用的壁纸 class（simple 没有专属皮肤，走空 class）
function wallpaperClass(wp) {
  const w = wp || readWallpaper()
  if (w.type !== 'preset') return ''
  return w.id === SIMPLE ? '' : w.id
}

// 列表 / 设置 / 对话页根节点共用的外观 class：'muse' / 'muse night' / ''
function skinClass(wp) {
  const on = wp === undefined ? readMuse() : isMuse(wp)
  if (!on) return ''
  return isNight(wp) ? 'muse night' : 'muse'
}

// 系统导航栏 / 状态栏随外观切换：暗夜黑底白字，缪斯浅色白底黑字，关掉缪斯回 app.json 的默认。
// custom 导航的页面（chat）也要调，frontColor 决定状态栏时间/电量颜色。
// 顺带把皮肤同步给 markdown 解析器：rich-text 里的内联 code / 表格是内联样式，
// 吃不到 CSS 变量，暗夜要换一套深色（见 utils/markdown.js setNight）。
function applyNavBar() {
  const night = isNight()
  const muse = readMuse()
  try { require('./markdown').setNight(night) } catch {}
  if (muse) {
    wx.setNavigationBarColor({
      frontColor: night ? '#ffffff' : '#000000',
      backgroundColor: night ? '#000000' : '#ffffff',
      animation: { duration: 0 },
    })
    wx.setBackgroundColor({
      backgroundColor: night ? '#000000' : '#f3f4f6',
      backgroundColorTop: night ? '#000000' : '#ffffff',
      backgroundColorBottom: night ? '#000000' : '#f3f4f6',
    })
  } else {
    wx.setNavigationBarColor({
      frontColor: '#000000',
      backgroundColor: '#ffffff',
      animation: { duration: 0 },
    })
    wx.setBackgroundColor({
      backgroundColor: '#f9fafb',
      backgroundColorTop: '#ffffff',
      backgroundColorBottom: '#f9fafb',
    })
  }
}

// 设置页显示用
function presetName(id) {
  const p = PRESET_WALLPAPERS.find((i) => i.id === id)
  return p ? p.name : id
}

module.exports = {
  MUSE,
  SIMPLE,
  NIGHT,
  PRESET_WALLPAPERS,
  readWallpaper,
  readCardStyle,
  readMuse,
  setMuse,
  isMuse,
  isNight,
  wallpaperClass,
  skinClass,
  applyNavBar,
  presetName,
}
