/** Word patterns shared by the assessments of controls and of menu bar items. */

export const PAYMENT =
  /\b(pay|payment|buy|purchase|checkout|place (?:the )?order|subscribe|donate|book now|transfer money)\b|付款|支付|购买|下单|订阅|转账/iu;
export const GRANT = /\b(authori[sz]e|grant access|allow access|give access)\b|授权|允许访问/iu;
export const DELETE =
  /\b(delete|remove|discard|erase|trash|destroy|unsubscribe|close account|cancel subscription)\b|删除|移除|清空|注销/iu;
export const SUBMIT =
  /\b(send|submit|publish|post|save|update|create|apply|confirm|approve|reject)\b|发送|提交|发布|保存|确认/iu;
export const UPLOAD = /\b(upload|attach file|attach document)\b|上传/iu;
export const SECURITY =
  /\b(?:enable|disable|change|reset|remove|turn (?:on|off))\b.{0,40}\b(?:security|protection|firewall|permissions?|password|two[- ]factor)\b/iu;
export const TERMINAL_APP = /^(?:Terminal|iTerm2?|Ghostty|Warp|Alacritty|kitty|WezTerm|Hyper)$/iu;
/** Files that run something when opened. */
export const RUNNABLE =
  /\.(?:app|command|sh|tool|terminal|scpt|applescript|workflow|pkg|mpkg|dmg|jar)$/iu;
