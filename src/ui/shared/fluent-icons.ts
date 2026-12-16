import alert from '@fluentui/svg-icons/icons/alert_20_regular.svg?raw'
import agent from '@fluentui/svg-icons/icons/bot_20_regular.svg?raw'
import arrowClockwise from '@fluentui/svg-icons/icons/arrow_clockwise_20_regular.svg?raw'
import arrowDown from '@fluentui/svg-icons/icons/arrow_down_20_regular.svg?raw'
import bookOpen from '@fluentui/svg-icons/icons/book_open_20_regular.svg?raw'
import box from '@fluentui/svg-icons/icons/box_20_regular.svg?raw'
import checkmark from '@fluentui/svg-icons/icons/checkmark_20_regular.svg?raw'
import copy from '@fluentui/svg-icons/icons/copy_20_regular.svg?raw'
import deleteIcon from '@fluentui/svg-icons/icons/delete_20_regular.svg?raw'
import dismiss from '@fluentui/svg-icons/icons/dismiss_20_regular.svg?raw'
import documentText from '@fluentui/svg-icons/icons/document_text_20_regular.svg?raw'
import edit from '@fluentui/svg-icons/icons/edit_20_regular.svg?raw'
import reorderDotsVertical from '@fluentui/svg-icons/icons/re_order_dots_vertical_20_regular.svg?raw'
import history from '@fluentui/svg-icons/icons/history_20_regular.svg?raw'
import key from '@fluentui/svg-icons/icons/key_20_regular.svg?raw'
import lockClosed from '@fluentui/svg-icons/icons/lock_closed_20_regular.svg?raw'
import lockOpen from '@fluentui/svg-icons/icons/lock_open_20_regular.svg?raw'
import mic from '@fluentui/svg-icons/icons/mic_20_regular.svg?raw'
import minimize from '@fluentui/svg-icons/icons/subtract_20_regular.svg?raw'
import openIcon from '@fluentui/svg-icons/icons/open_20_regular.svg?raw'
import panelRight from '@fluentui/svg-icons/icons/panel_right_20_regular.svg?raw'
import pause from '@fluentui/svg-icons/icons/pause_20_regular.svg?raw'
import people from '@fluentui/svg-icons/icons/people_20_regular.svg?raw'
import play from '@fluentui/svg-icons/icons/play_20_regular.svg?raw'
import power from '@fluentui/svg-icons/icons/power_20_regular.svg?raw'
import prohibited from '@fluentui/svg-icons/icons/prohibited_20_regular.svg?raw'
import recordStop from '@fluentui/svg-icons/icons/record_stop_20_regular.svg?raw'
import search from '@fluentui/svg-icons/icons/search_20_regular.svg?raw'
import settings from '@fluentui/svg-icons/icons/settings_20_regular.svg?raw'
import soundWave from '@fluentui/svg-icons/icons/sound_wave_circle_20_regular.svg?raw'
import sparkle from '@fluentui/svg-icons/icons/sparkle_20_regular.svg?raw'
import speaker from '@fluentui/svg-icons/icons/speaker_2_20_regular.svg?raw'
import spinner from '@fluentui/svg-icons/icons/spinner_ios_20_regular.svg?raw'
import stop from '@fluentui/svg-icons/icons/stop_20_regular.svg?raw'
import tray from '@fluentui/svg-icons/icons/tray_item_add_20_regular.svg?raw'

const ICONS: Readonly<Record<string, string>> = Object.freeze({
  ban: prohibited,
  ready: power,
  spinner,
  wave: soundWave,
  pause,
  stopping: recordStop,
  recover: arrowClockwise,
  alert,
  play,
  stop,
  retry: arrowClockwise,
  settings,
  model: box,
  permission: key,
  grip: reorderDotsVertical,
  history,
  lock: lockClosed,
  unlock: lockOpen,
  minimize,
  close: dismiss,
  agent: agent,
  mic,
  speaker: speaker,
  dual: people,
  people,
  sparkle,
  panelRight,
  book: bookOpen,
  document: documentText,
  copy,
  delete: deleteIcon,
  edit,
  search,
  arrowDown,
  checkmark: checkmark,
  tray,
  openInNew: openIcon
})

const NAMES = Object.freeze(Object.keys(ICONS))

function installSprite (): void {}

function iconMarkup (name: string): string {
  const svg = ICONS[name]
  if (!svg) throw new TypeError(`Fluent icon is not registered: ${name}`)
  return svg.replace('<svg ', '<svg class="icon" aria-hidden="true" focusable="false" fill="currentColor" ')
}

export default Object.freeze({ NAMES, installSprite, iconMarkup })
