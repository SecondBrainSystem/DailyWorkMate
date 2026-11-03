/**
 * Official API-key providers. They sit beside the web-account providers: same proxy, same model
 * catalog, but authenticated with the vendor's own API key and billed by the vendor.
 */
export type ApiProtocol = 'openai' | 'anthropic'
/**
 * How the model list is read: OpenAI-style `/models`, Anthropic `/v1/models`, Gemini's native list,
 * or Cline's recommended-models feed (its free models only; the feed takes no key).
 */
export type ApiModelList = 'openai' | 'anthropic' | 'gemini' | 'cline'
/** Picker group: the model's own maker, a relay reselling many makers, or a server on this machine. */
export type ApiPresetKind = 'vendor' | 'relay' | 'local'
/** Header the key is sent in when reading the model list; learned from the upstream's answer. */
export type ApiAuthHeader = 'bearer' | 'x-api-key'
export interface ApiRegion {
  id: string
  label: string
  /** OpenAI Chat base address (requests go to `{baseUrl}/chat/completions`). */
  baseUrl: string
  /** Anthropic Messages base; the request path is completed by `anthropicMessagesUrl()`. */
  anthropicBaseUrl?: string
  /** OpenAI Responses base (`{responsesBaseUrl}/responses`). */
  responsesBaseUrl?: string
  keyUrl: string
  /** Plan address: a key bought for this plan only works here. */
  plan?: boolean
  /** Models to offer when the address has no `/models`, or its list is not the plan's. */
  staticModels?: string[]
  /** models.dev provider id; overrides the preset's. */
  catalog?: string
}
export interface ApiPreset {
  id: string
  name: string
  protocol: ApiProtocol
  modelList: ApiModelList
  /** First region is the default. Empty for the custom OpenAI-compatible entry. */
  regions: ApiRegion[]
  kind: ApiPresetKind
  /** Icon of the matching web provider, when there is one. */
  icon?: string
  keyPlaceholder?: string
  /** models.dev provider id. */
  catalog?: string
  /** Local servers: the key may be left empty. */
  keyOptional?: boolean
  /** Optional request headers the vendor documents; the user fills in their values. */
  headerHints?: string[]
  /** What the regions choose between; `region` when unset. */
  regionLabel?: 'region' | 'plan'
  /** Regions with `staticModels` use them instead of asking `/models`. */
  noList?: boolean
  /** One line under the name. */
  note?: { zh: string; en: string }
  /** Name shown in the UI language; `name` when unset. `name` still names new providers. */
  displayName?: { zh: string; en: string }
  /**
   * Fixed client identification headers. Written into the provider's headers when it is added and
   * again on every model refresh (they win over a user header of the same name, in any case).
   */
  clientHeaders?: Record<string, string>
}

// Adapted from yetone/magpie (MIT): internal/provider/cline.go (ClineVersion, clineHeaders, clineFree).
/** The Cline desktop release the Cline preset identifies as. */
export const CLINE_CLIENT_VERSION = '3.5.54'
/**
 * What Cline's desktop app sends the Cline API. Its free models are refused with 403 "only available
 * via Cline product surfaces" without them, and X-CLIENT-TYPE decides which free list the feed returns.
 */
export const CLINE_CLIENT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'HTTP-Referer': 'https://cline.bot',
  'X-Title': 'Cline',
  'X-IS-MULTIROOT': 'false',
  'X-CLIENT-TYPE': 'cline-desktop',
  'X-CLIENT-VERSION': CLINE_CLIENT_VERSION,
  'User-Agent': `Cline/${CLINE_CLIENT_VERSION}`,
})
/** Cline's free models as its desktop app listed them (2026-10-02), for when the feed cannot be read. */
export const CLINE_FREE_FALLBACK: readonly string[] = Object.freeze([
  'cline-free/deepseek-v4.1-flash',
  'stealth/space-bunny-alpha',
  'cline-free/mimo-v2.6-flash',
  'cline-free/muse-spark-1.3-contributor',
])

// Endpoints, plan model lists and notes adapted from yetone/magpie (MIT): internal/provider/presets.go
const ARK_PLAN_MODELS = ['ark-code-latest', 'doubao-seed-evolving', 'doubao-seed-2.1-pro', 'doubao-seed-2.1-lite', 'doubao-seed-2.0-mini', 'minimax-m3',
  'glm-5.3', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-economy', 'deepseek-v4-flash', 'deepseek-v4-pro', 'kimi-k2.8-preview', 'kimi-k3', 'kimi-k3.1-pro']
const ALIBABA_PLAN_MODELS = ['auto', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash',
  'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731', 'glm-5.3', 'glm-5.2']
const QIANFAN_PLAN_MODELS = ['qianfan-code-latest', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4-pro-0813',
  'deepseek-v4-flash', 'deepseek-v4-flash-0731', 'deepseek-v3.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-5.1', 'glm-5']
const TENCENT_PLAN_MODELS = ['tc-code-latest', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-5.1', 'glm-5', 'kimi-k3', 'kimi-k2.7-code',
  'deepseek-v4-pro-202606', 'deepseek-v4-flash-202605', 'minimax-m3', 'minimax-m2.7', 'hy4-preview', 'hy3']
const TENCENT_ENTERPRISE_MODELS = ['auto', 'hy4-preview', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6',
  'minimax-m3', 'minimax-m2.7', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731',
  'deepseek-v4-pro-202606', 'deepseek-v4-flash-202605', 'mimo-v2.6-pro', 'mimo-v2.6-flash']
const HUAWEI_PLAN_MODELS = ['glm-5.3', 'glm-5.1', 'kimi-k2.6', 'deepseek-v4.1-flash', 'deepseek-v4-flash']

const PAYG = '按量 · Pay as you go'

export const CUSTOM_API_PRESET = 'openai-compatible'
export const API_PRESETS: ApiPreset[] = [
  // ---- Vendors ----
  { id: 'openai', name: 'OpenAI', kind: 'vendor', protocol: 'openai', modelList: 'openai', keyPlaceholder: 'sk-…', catalog: 'openai',
    regions: [{ id: 'global', label: 'api.openai.com', baseUrl: 'https://api.openai.com/v1', responsesBaseUrl: 'https://api.openai.com/v1', keyUrl: 'https://platform.openai.com/api-keys' }] },
  { id: 'anthropic', name: 'Anthropic Claude', kind: 'vendor', protocol: 'anthropic', modelList: 'anthropic', keyPlaceholder: 'sk-ant-…', catalog: 'anthropic',
    headerHints: ['anthropic-workspace-id'],
    regions: [{ id: 'global', label: 'api.anthropic.com', baseUrl: 'https://api.anthropic.com', anthropicBaseUrl: 'https://api.anthropic.com', keyUrl: 'https://console.anthropic.com/settings/keys' }] },
  { id: 'gemini', name: 'Google Gemini', kind: 'vendor', protocol: 'openai', modelList: 'gemini', keyPlaceholder: 'AIza…', catalog: 'google',
    note: { zh: 'Gemini Developer API', en: 'Gemini Developer API' },
    regions: [{ id: 'global', label: 'generativelanguage.googleapis.com', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyUrl: 'https://aistudio.google.com/apikey' }] },
  { id: 'deepseek', name: 'DeepSeek', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'deepseek', keyPlaceholder: 'sk-…', catalog: 'deepseek',
    regions: [{ id: 'global', label: 'api.deepseek.com', baseUrl: 'https://api.deepseek.com', responsesBaseUrl: 'https://api.deepseek.com/v1', anthropicBaseUrl: 'https://api.deepseek.com/anthropic', keyUrl: 'https://platform.deepseek.com/api_keys' }] },
  { id: 'zhipu', name: '智谱 GLM', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'glm', catalog: 'zhipuai',
    regions: [
      { id: 'cn', label: '中国 · open.bigmodel.cn', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', anthropicBaseUrl: 'https://open.bigmodel.cn/api/anthropic', keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys' },
      { id: 'coding', label: 'Coding Plan · open.bigmodel.cn', baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', responsesBaseUrl: 'https://open.bigmodel.cn/api/v1', anthropicBaseUrl: 'https://open.bigmodel.cn/api/anthropic', keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys', plan: true },
      { id: 'intl', label: 'International · api.z.ai', baseUrl: 'https://api.z.ai/api/paas/v4', anthropicBaseUrl: 'https://api.z.ai/api/anthropic', keyUrl: 'https://z.ai/manage-apikey/apikey-list' },
    ] },
  { id: 'zai', name: 'Z.ai', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'zai', catalog: 'zhipuai', regionLabel: 'plan',
    regions: [
      { id: 'api', label: PAYG, baseUrl: 'https://api.z.ai/api/paas/v4', anthropicBaseUrl: 'https://api.z.ai/api/anthropic', keyUrl: 'https://z.ai/manage-apikey/apikey-list' },
      { id: 'coding', label: 'Coding Plan', baseUrl: 'https://api.z.ai/api/coding/paas/v4', responsesBaseUrl: 'https://api.z.ai/api/v1', anthropicBaseUrl: 'https://api.z.ai/api/anthropic', keyUrl: 'https://z.ai/manage-apikey/apikey-list', plan: true },
    ] },
  { id: 'moonshot', name: 'Moonshot Kimi', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'kimi', keyPlaceholder: 'sk-…', catalog: 'moonshotai',
    regions: [
      { id: 'cn', label: '中国 · api.moonshot.cn', baseUrl: 'https://api.moonshot.cn/v1', anthropicBaseUrl: 'https://api.moonshot.cn/anthropic', keyUrl: 'https://platform.moonshot.cn/console/api-keys' },
      { id: 'intl', label: 'International · api.moonshot.ai', baseUrl: 'https://api.moonshot.ai/v1', anthropicBaseUrl: 'https://api.moonshot.ai/anthropic', keyUrl: 'https://platform.moonshot.ai/console/api-keys' },
    ] },
  { id: 'kimi-code', name: 'Kimi Code', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'kimi',
    note: { zh: 'Kimi Code 会员；国际和国内账号不互通', en: 'Kimi Code membership; China and international accounts are separate' },
    regions: [
      { id: 'intl', label: 'International · api.kimi.ai', baseUrl: 'https://api.kimi.ai/coding/v1', anthropicBaseUrl: 'https://api.kimi.ai/coding', keyUrl: 'https://www.kimi.ai/code/console', plan: true, catalog: 'kimi-code-plan-global' },
      { id: 'cn', label: '中国 · api.kimi.com', baseUrl: 'https://api.kimi.com/coding/v1', anthropicBaseUrl: 'https://api.kimi.com/coding', keyUrl: 'https://www.kimi.com/code/console', plan: true, catalog: 'kimi-code-plan-cn' },
    ] },
  { id: 'qwen', name: '阿里百炼 Qwen', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'qwen', keyPlaceholder: 'sk-…', catalog: 'alibaba',
    regions: [
      { id: 'cn', label: '中国 · dashscope.aliyuncs.com', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', anthropicBaseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic', keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1' },
      { id: 'intl', label: 'International · dashscope-intl', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', anthropicBaseUrl: 'https://dashscope-intl.aliyuncs.com/apps/anthropic', keyUrl: 'https://modelstudio.console.alibabacloud.com/?apiKey=1' },
    ] },
  { id: 'qwen-token-plan', name: '千问 Token Plan', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'qwen', keyPlaceholder: 'sk-sp-…',
    note: { zh: '千问 AI 平台订阅；sk-sp- Key 只能用于此地址', en: 'Qwen AI platform subscription; its sk-sp- key only works here' },
    regions: [{ id: 'plan', label: 'token-plan.maas.qianwenaiapi.com', baseUrl: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', anthropicBaseUrl: 'https://token-plan.maas.qianwenaiapi.com/apps/anthropic',
      keyUrl: 'https://platform.qianwenai.com/home/analytics/token-plan/individual', plan: true, staticModels: ALIBABA_PLAN_MODELS }] },
  { id: 'bailian-token-plan', name: '百炼 Token Plan', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'qwen', keyPlaceholder: 'sk-sp-…',
    note: { zh: '阿里云百炼订阅；sk-sp- Key 只能用于此地址', en: 'Alibaba Cloud Bailian subscription; its sk-sp- key only works here' },
    regions: [{ id: 'plan', label: 'token-plan.cn-beijing.maas.aliyuncs.com', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', anthropicBaseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
      keyUrl: 'https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal', plan: true, staticModels: ALIBABA_PLAN_MODELS }] },
  { id: 'minimax', name: 'MiniMax', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'minimax', catalog: 'minimax',
    regions: [
      { id: 'cn', label: '中国 · api.minimaxi.com', baseUrl: 'https://api.minimaxi.com/v1', anthropicBaseUrl: 'https://api.minimaxi.com/anthropic', keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key' },
      { id: 'intl', label: 'International · api.minimax.io', baseUrl: 'https://api.minimax.io/v1', anthropicBaseUrl: 'https://api.minimax.io/anthropic', keyUrl: 'https://www.minimax.io/platform/user-center/basic-information/interface-key' },
    ] },
  { id: 'stepfun', name: '阶跃星辰 StepFun', kind: 'vendor', protocol: 'openai', modelList: 'openai',
    note: { zh: 'Step Plan 的 Key 只能用于套餐地址', en: 'A Step Plan key only works at the plan address' },
    regions: [
      { id: 'plan-cn', label: 'Step Plan · 中国 api.stepfun.com', baseUrl: 'https://api.stepfun.com/step_plan/v1', anthropicBaseUrl: 'https://api.stepfun.com/step_plan', keyUrl: 'https://platform.stepfun.com/interface-key', plan: true, catalog: 'stepfun-step-plan' },
      { id: 'cn', label: '按量 · 中国 api.stepfun.com', baseUrl: 'https://api.stepfun.com/v1', anthropicBaseUrl: 'https://api.stepfun.com', keyUrl: 'https://platform.stepfun.com/interface-key', catalog: 'stepfun' },
      { id: 'plan-intl', label: 'Step Plan · International api.stepfun.ai', baseUrl: 'https://api.stepfun.ai/step_plan/v1', anthropicBaseUrl: 'https://api.stepfun.ai/step_plan', keyUrl: 'https://platform.stepfun.ai/interface-key', plan: true, catalog: 'stepfun-ai-step-plan' },
      { id: 'intl', label: 'Pay as you go · International api.stepfun.ai', baseUrl: 'https://api.stepfun.ai/v1', anthropicBaseUrl: 'https://api.stepfun.ai', keyUrl: 'https://platform.stepfun.ai/interface-key', catalog: 'stepfun-ai' },
    ] },
  { id: 'xiaomi', name: '小米 MiMo', kind: 'vendor', protocol: 'openai', modelList: 'openai', icon: 'mimo', catalog: 'xiaomi',
    note: { zh: 'Token Plan 的 tp- Key 只能用于所选区域的套餐地址', en: 'A Token Plan tp- key only works at its own region\'s plan address' },
    regions: [
      { id: 'plan-cn', label: 'Token Plan · 中国', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', responsesBaseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', anthropicBaseUrl: 'https://token-plan-cn.xiaomimimo.com/anthropic', keyUrl: 'https://platform.xiaomimimo.com/token-plan', plan: true, catalog: 'xiaomi-token-plan-cn' },
      { id: 'plan-sgp', label: 'Token Plan · Singapore', baseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1', responsesBaseUrl: 'https://token-plan-sgp.xiaomimimo.com/v1', anthropicBaseUrl: 'https://token-plan-sgp.xiaomimimo.com/anthropic', keyUrl: 'https://platform.xiaomimimo.com/token-plan', plan: true, catalog: 'xiaomi-token-plan-sgp' },
      { id: 'plan-ams', label: 'Token Plan · Europe', baseUrl: 'https://token-plan-ams.xiaomimimo.com/v1', responsesBaseUrl: 'https://token-plan-ams.xiaomimimo.com/v1', anthropicBaseUrl: 'https://token-plan-ams.xiaomimimo.com/anthropic', keyUrl: 'https://platform.xiaomimimo.com/token-plan', plan: true, catalog: 'xiaomi-token-plan-ams' },
      { id: 'api', label: PAYG, baseUrl: 'https://api.xiaomimimo.com/v1', responsesBaseUrl: 'https://api.xiaomimimo.com/v1', anthropicBaseUrl: 'https://api.xiaomimimo.com/anthropic', keyUrl: 'https://platform.xiaomimimo.com' },
    ] },
  { id: 'volcengine', name: '火山方舟 Volcengine Ark', kind: 'vendor', protocol: 'openai', modelList: 'openai', regionLabel: 'plan', noList: true,
    note: { zh: 'Coding / Agent Plan 的 Key 只能用于各自的套餐地址', en: 'Coding and Agent Plan keys only work at their own plan address' },
    regions: [
      { id: 'coding', label: 'Coding Plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', responsesBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', anthropicBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding', keyUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey', plan: true, staticModels: ARK_PLAN_MODELS },
      { id: 'agent', label: 'Agent Plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', responsesBaseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', anthropicBaseUrl: 'https://ark.cn-beijing.volces.com/api/plan', keyUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey', plan: true, staticModels: ARK_PLAN_MODELS },
      { id: 'api', label: PAYG, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', responsesBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3', keyUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey' },
    ] },
  { id: 'baidu-qianfan', name: '百度千帆 Qianfan', kind: 'vendor', protocol: 'openai', modelList: 'openai', regionLabel: 'plan', noList: true,
    note: { zh: 'Token Plan 个人版 / 企业版，各用各的 Key', en: 'Personal and enterprise Token Plans, each on its own key' },
    regions: [
      { id: 'personal', label: 'Token Plan 个人版 / Personal', baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal', responsesBaseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal', anthropicBaseUrl: 'https://qianfan.baidubce.com/anthropic/tokenplan/personal', keyUrl: 'https://console.bce.baidu.com/qianfan/resource/token-plan', plan: true, staticModels: QIANFAN_PLAN_MODELS },
      { id: 'team', label: 'Token Plan 企业版 / Enterprise', baseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/team', responsesBaseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/team', anthropicBaseUrl: 'https://qianfan.baidubce.com/anthropic/tokenplan/team', keyUrl: 'https://console.bce.baidu.com/qianfan/resource/token-plan', plan: true, staticModels: QIANFAN_PLAN_MODELS },
      { id: 'api', label: PAYG, baseUrl: 'https://qianfan.baidubce.com/v2', responsesBaseUrl: 'https://qianfan.baidubce.com/v2', anthropicBaseUrl: 'https://qianfan.baidubce.com/anthropic', keyUrl: 'https://console.bce.baidu.com/iam/#/iam/apikey/list' },
    ] },
  { id: 'tencent-cloud', name: '腾讯云 Tencent Cloud', kind: 'vendor', protocol: 'openai', modelList: 'openai',
    note: { zh: 'Token Plan 的 sk-tp- Key 只能用于套餐地址', en: 'A Token Plan sk-tp- key only works at the plan address' },
    regions: [
      { id: 'plan', label: 'Token Plan · 中国', baseUrl: 'https://api.lkeap.cloud.tencent.com/plan/v3', anthropicBaseUrl: 'https://api.lkeap.cloud.tencent.com/plan/anthropic', keyUrl: 'https://console.cloud.tencent.com/tokenhub/tokenplan', plan: true, staticModels: TENCENT_PLAN_MODELS },
      { id: 'cn', label: 'TokenHub 按量 · 中国', baseUrl: 'https://tokenhub.tencentmaas.com/v1', responsesBaseUrl: 'https://tokenhub.tencentmaas.com/v1', anthropicBaseUrl: 'https://tokenhub.tencentmaas.com', keyUrl: 'https://console.cloud.tencent.com/tokenhub/apikey', catalog: 'tencent-tokenhub' },
      { id: 'intl', label: 'TokenHub Pay as you go · Global', baseUrl: 'https://tokenhub-intl.tencentmaas.com/v1', responsesBaseUrl: 'https://tokenhub-intl.tencentmaas.com/v1', anthropicBaseUrl: 'https://tokenhub-intl.tencentmaas.com', keyUrl: 'https://console.tencentcloud.com/tokenhub/apikey', catalog: 'tencent-tokenhub' },
      { id: 'enterprise', label: '企业版 Token Plan · 中国', baseUrl: 'https://tokenhub.tencentmaas.com/plan/v3', responsesBaseUrl: 'https://tokenhub.tencentmaas.com/plan/v3', anthropicBaseUrl: 'https://tokenhub.tencentmaas.com/plan/anthropic', keyUrl: 'https://console.cloud.tencent.com/tokenhub/tokenplan', plan: true, staticModels: TENCENT_ENTERPRISE_MODELS },
      { id: 'enterprise-intl', label: 'Enterprise Token Plan · Global', baseUrl: 'https://tokenhub-intl.tencentmaas.com/plan/v3', responsesBaseUrl: 'https://tokenhub-intl.tencentmaas.com/plan/v3', anthropicBaseUrl: 'https://tokenhub-intl.tencentmaas.com/plan/anthropic', keyUrl: 'https://console.tencentcloud.com/tokenhub/tokenplan', plan: true, staticModels: TENCENT_ENTERPRISE_MODELS },
    ] },
  { id: 'huaweicloud', name: '华为云 MaaS', kind: 'vendor', protocol: 'openai', modelList: 'openai', regionLabel: 'plan',
    note: { zh: 'Token Plan · 西南-贵阳一', en: 'Token Plan · CN Southwest-Guiyang1' },
    regions: [
      { id: 'plan', label: 'Token Plan', baseUrl: 'https://api.modelarts-maas.com/plan/v2', anthropicBaseUrl: 'https://api.modelarts-maas.com/plan/anthropic', keyUrl: 'https://console.huaweicloud.com/modelarts/?#/model-studio/authmanage', plan: true, staticModels: HUAWEI_PLAN_MODELS },
      { id: 'api', label: PAYG, baseUrl: 'https://api.modelarts-maas.com/openai/v1', anthropicBaseUrl: 'https://api.modelarts-maas.com/anthropic', keyUrl: 'https://console.huaweicloud.com/modelarts/?#/model-studio/authmanage' },
    ] },
  { id: 'xai', name: 'xAI Grok', kind: 'vendor', protocol: 'openai', modelList: 'openai', keyPlaceholder: 'xai-…', catalog: 'xai',
    regions: [{ id: 'global', label: 'api.x.ai', baseUrl: 'https://api.x.ai/v1', responsesBaseUrl: 'https://api.x.ai/v1', anthropicBaseUrl: 'https://api.x.ai', keyUrl: 'https://console.x.ai' }] },
  { id: 'mistral', name: 'Mistral', kind: 'vendor', protocol: 'openai', modelList: 'openai', catalog: 'mistral',
    regions: [{ id: 'global', label: 'api.mistral.ai', baseUrl: 'https://api.mistral.ai/v1', keyUrl: 'https://console.mistral.ai/api-keys' }] },
  { id: 'groq', name: 'Groq', kind: 'vendor', protocol: 'openai', modelList: 'openai', catalog: 'groq', keyPlaceholder: 'gsk_…',
    regions: [{ id: 'global', label: 'api.groq.com', baseUrl: 'https://api.groq.com/openai/v1', responsesBaseUrl: 'https://api.groq.com/openai/v1', keyUrl: 'https://console.groq.com/keys' }] },
  { id: 'ollama-cloud', name: 'Ollama Cloud', kind: 'vendor', protocol: 'openai', modelList: 'openai', catalog: 'ollama-cloud',
    note: { zh: 'Ollama 云端模型，需要 API Key', en: 'Ollama cloud models, with an API key' },
    regions: [{ id: 'global', label: 'ollama.com', baseUrl: 'https://ollama.com/v1', anthropicBaseUrl: 'https://ollama.com', keyUrl: 'https://ollama.com/settings/keys' }] },
  { id: 'nous', name: 'Nous Portal', kind: 'vendor', protocol: 'openai', modelList: 'openai',
    note: { zh: 'Nous Research 的 Hermes 及其他模型', en: 'Nous Research · Hermes and other models' },
    regions: [{ id: 'global', label: 'inference-api.nousresearch.com', baseUrl: 'https://inference-api.nousresearch.com/v1', keyUrl: 'https://portal.nousresearch.com' }] },

  // ---- Relays ----
  { id: 'openrouter', name: 'OpenRouter', kind: 'relay', protocol: 'openai', modelList: 'openai', catalog: 'openrouter', keyPlaceholder: 'sk-or-…',
    headerHints: ['HTTP-Referer', 'X-OpenRouter-Title'],
    regions: [{ id: 'global', label: 'openrouter.ai', baseUrl: 'https://openrouter.ai/api/v1', anthropicBaseUrl: 'https://openrouter.ai/api', keyUrl: 'https://openrouter.ai/keys' }] },
  { id: 'opencode-go', name: 'OpenCode Go', kind: 'relay', protocol: 'openai', modelList: 'openai', catalog: 'opencode-go',
    note: { zh: '开源编程模型订阅，$10/月', en: 'Open coding models, $10/month' },
    regions: [{ id: 'global', label: 'opencode.ai/zen/go', baseUrl: 'https://opencode.ai/zen/go/v1', responsesBaseUrl: 'https://opencode.ai/zen/go/v1', anthropicBaseUrl: 'https://opencode.ai/zen/go', keyUrl: 'https://opencode.ai/auth', plan: true }] },
  { id: 'siliconflow', name: '硅基流动 SiliconFlow', kind: 'relay', protocol: 'openai', modelList: 'openai', catalog: 'siliconflow',
    note: { zh: '国内站和国际站账号不通用', en: 'The China and international sites use separate accounts' },
    regions: [
      { id: 'cn', label: '中国 · api.siliconflow.cn', baseUrl: 'https://api.siliconflow.cn/v1', keyUrl: 'https://cloud.siliconflow.cn/account/ak' },
      { id: 'intl', label: 'International · api.siliconflow.com', baseUrl: 'https://api.siliconflow.com/v1', keyUrl: 'https://cloud.siliconflow.com/account/ak' },
    ] },
  { id: 'nvidia', name: 'NVIDIA NIM', kind: 'relay', protocol: 'openai', modelList: 'openai', catalog: 'nvidia', keyPlaceholder: 'nvapi-…',
    regions: [{ id: 'global', label: 'integrate.api.nvidia.com', baseUrl: 'https://integrate.api.nvidia.com/v1', keyUrl: 'https://build.nvidia.com/settings/api-keys' }] },
  { id: 'modelscope', name: '魔搭 ModelScope', kind: 'relay', protocol: 'openai', modelList: 'openai', catalog: 'modelscope',
    note: { zh: 'API-Inference，使用 ModelScope 访问令牌', en: 'API-Inference, with a ModelScope access token' },
    regions: [{ id: 'cn', label: 'api-inference.modelscope.cn', baseUrl: 'https://api-inference.modelscope.cn/v1', responsesBaseUrl: 'https://api-inference.modelscope.cn/v1', keyUrl: 'https://modelscope.cn/my/myaccesstoken' }] },
  { id: 'together', name: 'Together AI', kind: 'relay', protocol: 'openai', modelList: 'openai', catalog: 'togetherai',
    regions: [{ id: 'global', label: 'api.together.xyz', baseUrl: 'https://api.together.xyz/v1', keyUrl: 'https://api.together.ai/settings/api-keys' }] },
  { id: 'fireworks', name: 'Fireworks', kind: 'relay', protocol: 'openai', modelList: 'openai', catalog: 'fireworks-ai',
    regions: [{ id: 'global', label: 'api.fireworks.ai', baseUrl: 'https://api.fireworks.ai/inference/v1', keyUrl: 'https://app.fireworks.ai/settings/users/api-keys' }] },
  { id: 'aihubmix', name: 'AiHubMix', kind: 'relay', protocol: 'openai', modelList: 'openai',
    regions: [{ id: 'global', label: 'aihubmix.com', baseUrl: 'https://aihubmix.com/v1', anthropicBaseUrl: 'https://aihubmix.com', keyUrl: 'https://console.aihubmix.com/token' }] },
  { id: '302ai', name: '302.AI', kind: 'relay', protocol: 'openai', modelList: 'openai',
    regions: [{ id: 'global', label: 'api.302.ai', baseUrl: 'https://api.302.ai/v1', anthropicBaseUrl: 'https://api.302.ai', keyUrl: 'https://302.ai/api-keys/list' }] },
  { id: 'cherryin', name: 'CherryIN', kind: 'relay', protocol: 'openai', modelList: 'openai',
    regions: [{ id: 'global', label: 'open.cherryin.ai', baseUrl: 'https://open.cherryin.ai/v1', responsesBaseUrl: 'https://open.cherryin.ai/v1', anthropicBaseUrl: 'https://open.cherryin.ai', keyUrl: 'https://open.cherryin.ai/console/token' }] },
  // Free models only (the feed's `free` list); ClinePass is a paid plan and is not offered here.
  { id: 'cline', name: 'Cline Free Models', displayName: { zh: 'Cline 免费模型', en: 'Cline Free Models' }, kind: 'relay', protocol: 'openai', modelList: 'cline', keyPlaceholder: 'Cline API Key',
    note: {
      zh: '需要 Cline 账号 Key；每个免费模型每天有额度，用完只暂停该模型；请求会以 Cline 桌面端的身份发出',
      en: 'Requires a Cline account key; each free model has a daily allowance, and only that model pauses when it runs out; requests identify as the Cline desktop app',
    },
    clientHeaders: { ...CLINE_CLIENT_HEADERS },
    regions: [{ id: 'global', label: 'api.cline.bot', baseUrl: 'https://api.cline.bot/api/v1', keyUrl: 'https://app.cline.bot', staticModels: [...CLINE_FREE_FALLBACK] }] },

  // ---- Local servers ----
  { id: 'lmstudio', name: 'LM Studio', kind: 'local', protocol: 'openai', modelList: 'openai', keyOptional: true,
    note: { zh: '本地服务，默认端口 1234', en: 'Local server, port 1234 by default' },
    regions: [{ id: 'local', label: 'localhost:1234', baseUrl: 'http://localhost:1234/v1', keyUrl: 'https://lmstudio.ai' }] },
  { id: 'omlx', name: 'oMLX', kind: 'local', protocol: 'openai', modelList: 'openai', keyOptional: true,
    note: { zh: '本地服务，默认端口 8000', en: 'Local server, port 8000 by default' },
    regions: [{ id: 'local', label: 'localhost:8000', baseUrl: 'http://localhost:8000/v1', responsesBaseUrl: 'http://localhost:8000/v1', anthropicBaseUrl: 'http://localhost:8000', keyUrl: 'https://omlx.ai' }] },
  { id: 'mlx-serve', name: 'MLX-Serve', kind: 'local', protocol: 'openai', modelList: 'openai', keyOptional: true,
    note: { zh: '本地服务，默认端口 11234', en: 'Local server, port 11234 by default' },
    regions: [{ id: 'local', label: 'localhost:11234', baseUrl: 'http://localhost:11234/v1', responsesBaseUrl: 'http://localhost:11234/v1', anthropicBaseUrl: 'http://localhost:11234', keyUrl: 'https://github.com/ddalcu/mlx-serve' }] },

  { id: CUSTOM_API_PRESET, name: 'OpenAI Compatible', kind: 'relay', protocol: 'openai', modelList: 'openai', regions: [] },
]

export const apiPreset = (id: string | undefined) => API_PRESETS.find(preset => preset.id === id)

/** Model IDs that do not take chat requests: embeddings, speech, images, moderation, Responses-only models. */
const NON_CHAT = /(embed|rerank|moderation|whisper|tts|transcribe|dall-e|gpt-image|imagen|veo|audio|realtime|speech|paraformer|cosyvoice|sambert|wanx|wan2|aqa|computer-use|deep-research|codex|(^|-)o\d+-pro|gpt-5(\.\d+)?-pro|^babbage|^davinci)/i
export function chatModelIds(ids: unknown[]): string[] {
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && id.length <= 200).map(id => id.trim().replace(/^models\//, '')))]
    .filter(id => !NON_CHAT.test(id)).sort((a, b) => a.localeCompare(b))
}

export interface ApiProviderInput {
  presetId: string
  regionId?: string
  /** Required for the custom entry; overrides the preset address otherwise. */
  baseUrl?: string
  /** May be empty for presets with `keyOptional` (local servers). */
  apiKey: string
  /** Display name for the custom entry. */
  name?: string
  /** Extra request headers sent with every upstream request; applied when the provider is created. */
  headers?: Record<string, string>
}
export interface ApiProviderResult {
  providerId: string
  accountId: string
  models: string[]
  /** The preset was already configured; the key was added as another account. */
  addedKey: boolean
  /** Model names also served by other providers; requests rotate between them. */
  sharedModels: string[]
}
/** Edits an existing API provider. `null` or an empty string clears an address. */
export interface ApiProviderUpdate {
  providerId: string
  /** Replaces the provider's extra request headers. */
  headers?: Record<string, string>
  anthropicBaseUrl?: string | null
  responsesBaseUrl?: string | null
}
export interface ApiProviderUpdateResult {
  providerId: string
  headers: Record<string, string>
  anthropicBaseUrl?: string
  responsesBaseUrl?: string
}
