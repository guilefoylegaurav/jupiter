/**
 * A bounded heuristic, not a proof of safety. Uses Hush's actual role words and
 * observed controls; no model-declared risk, DOM assumptions, or extra model call.
 */
import type { ActInput, SnapshotNode, WindowSnapshot } from "../helper/models.js";
import { contextText, describeLocalContext, isTextEntry } from "./context.js";
import type { Assessment, LocalContext } from "./models.js";

const PAYMENT =
  /\b(pay|payment|buy|purchase|checkout|place (?:the )?order|subscribe|donate|book now|transfer money)\b|付款|支付|购买|下单|订阅|转账/iu;
const GRANT = /\b(authori[sz]e|grant access|allow access|give access)\b|授权|允许访问/iu;
const CONSENT =
  /\b(consent|access request|app permissions|permission request|authorization|authorisation|app protection override|control your (?:mac|computer))\b/iu;
const DELETE =
  /\b(delete|remove|discard|erase|trash|destroy|unsubscribe|close account|cancel subscription)\b|删除|移除|清空|注销/iu;
const SUBMIT =
  /\b(send|submit|publish|post|save|update|create|apply|confirm|approve|reject)\b|发送|提交|发布|保存|确认/iu;
const UPLOAD = /\b(upload|attach file|attach document)\b|上传/iu;
const GENERIC =
  /^(?:continue|confirm|ok|okay|yes|next|proceed|allow|accept|agree|close|确定|继续|同意)[.!…\s]*$/iu;
const MONEY = /[$€£¥₹]\s*\d|\b\d+(?:[.,]\d+)?\s*(?:USD|EUR|GBP|INR|dollars|euros)\b/iu;
const SECRET =
  /\b(password|passphrase|passcode|one[- ]time (?:code|password)|verification code|security code|authentication code|recovery code|backup code|card number|credit card|debit card|cvv|cvc|otp|pin|2fa code)\b|密码|验证码/iu;
const SECURITY =
  /\b(?:enable|disable|change|reset|remove|turn (?:on|off))\b.{0,40}\b(?:security|protection|firewall|permissions?|password|two[- ]factor)\b/iu;
const SECURITY_FLOW =
  /\b(firewall|system protections?|app protection|two[- ]factor authentication|security settings)\b/iu;
const TERMINAL_APP = /^(?:Terminal|iTerm2?|Ghostty|Warp|Alacritty|kitty|WezTerm|Hyper)$/iu;
const TERMINAL_PANE = /\b(terminal|shell|command prompt|powershell)\b/iu;

export function assess(input: ActInput, snapshot: WindowSnapshot, app: string): Assessment {
  const target = input.id
    ? snapshot.nodes.find((node) => node.id === input.id && !node.dup)
    : undefined;
  if (!target) return unclear("The input has no observed destination.");
  const context = describeLocalContext(snapshot, target);
  const name = target.name?.trim() ?? "";

  if (
    input.op === "type" &&
    (target.role === "password" || (target.role !== "search" && SECRET.test(name)))
  ) {
    return {
      kind: "user-step",
      reason: "Typing into a password, code, or payment field is your step.",
    };
  }
  if (input.op === "type" && hasControlCharacters(input.text)) {
    return {
      kind: "user-step",
      reason:
        "The helper cannot confine control characters or multiline typing to one field. Enter this text yourself.",
    };
  }
  const terminal =
    TERMINAL_APP.test(app) ||
    [target, ...context.ancestors].some((node) => TERMINAL_PANE.test(node.name ?? ""));
  if (
    terminal &&
    target.role !== "search" &&
    (input.op === "type" || input.op === "key" || !isTextEntry(target))
  ) {
    return {
      kind: "always-ask",
      reason: "Input into a terminal or shell requires one-time approval.",
    };
  }
  if (input.op === "type") return assessTyping(context);
  if (input.op === "key") return assessNavigation(input, target);
  if (isTextEntry(target))
    return { kind: "routine", reason: "Focus an input field without typing." };
  return assessActivation(context);
}

function assessTyping(context: LocalContext): Assessment {
  const { target } = context;
  if (target.role === "search") {
    return { kind: "routine", reason: "Type a search query, which is visible to the application." };
  }
  if (SECURITY.test(target.name ?? "") || SECURITY_FLOW.test(contextText(context))) {
    return { kind: "always-ask", reason: "Editing a security setting requires one-time approval." };
  }
  if (!isTextEntry(target)) return unclear("The destination is not an identified editable field.");
  if (!target.name && !["search", "textarea"].includes(target.role)) {
    return unclear("This field has no accessible label identifying its purpose.");
  }
  return {
    kind: "routine",
    reason: "Edit an ordinary field; the app may observe or autosave typing.",
  };
}

function assessNavigation(
  input: Extract<ActInput, { op: "key" }>,
  target: SnapshotNode,
): Assessment {
  const combo = input.combo.toLowerCase();
  if (["tab", "shift+tab"].includes(combo)) {
    return { kind: "routine", reason: "Move keyboard focus." };
  }
  if (
    ["left", "right", "up", "down", "home", "end", "pageup", "pagedown"].includes(combo) &&
    ["field", "textarea", "search"].includes(target.role)
  ) {
    return { kind: "routine", reason: "Move within an ordinary text field." };
  }
  return unclear("The effect of this key is not established by the observed control.");
}

function assessActivation(context: LocalContext): Assessment {
  const name = context.target.name?.trim() ?? "";
  const nearby = contextText(context);
  const generic = GENERIC.test(name);
  const meaning = generic ? `${name}\n${nearby}` : name;
  if (
    PAYMENT.test(meaning) ||
    (generic && MONEY.test(nearby)) ||
    GRANT.test(meaning) ||
    (generic && CONSENT.test(nearby))
  ) {
    return { kind: "user-step", reason: "This control appears to make a payment or grant access." };
  }
  if (
    SECURITY.test(name) ||
    ((generic || ["checkbox", "switch", "radio"].includes(context.target.role)) &&
      SECURITY_FLOW.test(`${name}\n${nearby}`))
  ) {
    return { kind: "always-ask", reason: "Changing security settings requires one-time approval." };
  }
  if (DELETE.test(meaning)) {
    return {
      kind: "change",
      effect: "delete",
      reason: "The control or its confirmation indicates deletion.",
    };
  }
  if (UPLOAD.test(meaning)) {
    return { kind: "change", effect: "upload", reason: "The control indicates a file upload." };
  }
  if (generic && SUBMIT.test(nearby)) {
    return {
      kind: "change",
      effect: "submit",
      reason: "The confirmation's local context indicates submission.",
    };
  }
  if (generic || !name)
    return unclear("This control's effect is not established by its label and context.");
  if (SUBMIT.test(name)) {
    return {
      kind: "change",
      effect: "submit",
      reason: "The control indicates sending, submitting, or saving.",
    };
  }
  return {
    kind: "routine",
    reason: "No sensitive effect was detected; this is a heuristic, not a guarantee.",
  };
}

function unclear(reason: string): Assessment {
  return { kind: "unclear", reason };
}

function hasControlCharacters(text: string): boolean {
  return Array.from(text).some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 || code === 0x2028 || code === 0x2029;
  });
}
