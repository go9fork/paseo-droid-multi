import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { KEY_MODES } from "./accounts-validation";

export const KEY_SOURCES = ["none", "keychain", "env", "file", "cmd", "inline"] as const;

export const AccountSummary = z.object({
  id: z.string(),
  /** 账号标识后缀；默认账号为空串。provider ID = droid-multi-<后缀>，创建后不可修改。 */
  suffix: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  keySource: z.enum(KEY_SOURCES),
  /** 钥匙串条目名、环境变量名、文件路径、命令数组文本；inline 与 none 没有。从不包含 key 本身。 */
  keyDetail: z.string().optional(),
});
export type AccountSummary = z.infer<typeof AccountSummary>;

export const listAccounts = defineRpc({
  name: "droid-multi.accounts.list",
  input: z.object({}),
  output: z.object({ accounts: z.array(AccountSummary), keychainAvailable: z.boolean() }),
});

const failure = z.object({
  ok: z.literal(false),
  field: z.enum(["suffix", "label", "service", "value", "general"]),
  code: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});

export const saveAccount = defineRpc({
  name: "droid-multi.accounts.save",
  input: z.object({
    /** 空串表示默认账号（只能改显示名）。 */
    suffix: z.string(),
    label: z.string(),
    /** true 表示新增：账号标识不能与已有账号重复；false 表示编辑已有账号。 */
    create: z.boolean(),
    keyMode: z.enum(KEY_MODES),
    /** keychainRef 的钥匙串条目名。 */
    service: z.string().optional(),
    /** 各方式下用户填写的原始值：环境变量名、文件路径、命令 JSON、API Key；不含 env: 等前缀。 */
    value: z.string().optional(),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), id: z.string(), warning: z.object({ code: z.string(), params: z.record(z.string(), z.string()).optional() }).optional() }),
    failure,
  ]),
});

export const removeAccount = defineRpc({
  name: "droid-multi.accounts.remove",
  input: z.object({ suffix: z.string() }),
  output: z.union([z.object({ ok: z.literal(true), id: z.string() }), failure]),
});
