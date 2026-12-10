import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, SettingsSection, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { listAccounts, removeAccount, saveAccount, type AccountSummary } from "../shared/accounts-rpc";
import {
  KEY_MODES, validateLabel, validateService, validateSuffix, validateValue, type FieldError, type KeyMode,
} from "../shared/accounts-validation";
import { errorKey, messages, type Translate } from "./messages";
import { useDismissOnOutsidePress } from "./web";

type Theme = PluginSurfaceProps["theme"];
type Field = "suffix" | "label" | "service" | "value" | "general";
type Errors = Partial<Record<Field, FieldError>>;
type Editing = { kind: "new" } | { kind: "edit"; suffix: string };

const PREFIX = "droid-multi-";

function useT(): Translate {
  return useTranslation(messages).t as unknown as Translate;
}

function errorText(t: Translate, error: FieldError): string {
  return t(errorKey(error.code), error.params);
}

function summarize(t: Translate, account: AccountSummary): string {
  if (account.isDefault) return t("source.summary.local");
  if (account.keySource === "none" || account.keySource === "inline") return t(`source.summary.${account.keySource}`);
  return t(`source.summary.${account.keySource}`, { detail: account.keyDetail ?? "" });
}

/** react-native-web 在悬停时给 style 回调传 hovered；原生端没有，视为 false。 */
const isHovered = (state: unknown): boolean => Boolean((state as { hovered?: boolean }).hovered);

function Label({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>{children}</Text>;
}

function Hint({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{children}</Text>;
}

function FieldBlock({ theme, label, hint, error, children }: {
  theme: Theme; label: string; hint?: string; error?: string | null; children: ReactNode;
}) {
  return (
    <View style={{ gap: 6 }}>
      <Label theme={theme}>{label}</Label>
      {children}
      {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text> : hint ? <Hint theme={theme}>{hint}</Hint> : null}
    </View>
  );
}

interface InputProps {
  theme: Theme; value: string; onChangeText(text: string): void; onBlur(): void;
  placeholder?: string; secure?: boolean; disabled?: boolean; invalid?: boolean; prefix?: string;
}

function Input({ theme, value, onChangeText, onBlur, placeholder, secure, disabled, invalid, prefix }: InputProps) {
  const [focused, setFocused] = useState(false);
  return (
    <View
      style={{
        flexDirection: "row", alignItems: "center", borderWidth: 1, borderRadius: 10, paddingHorizontal: 12,
        borderColor: invalid ? theme.colors.statusDanger : focused ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface0, opacity: disabled ? 0.6 : 1,
      }}
    >
      {prefix ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>{prefix}</Text> : null}
      <TextInput
        value={value} onChangeText={onChangeText} placeholder={placeholder}
        onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); onBlur(); }}
        placeholderTextColor={theme.colors.foregroundMuted} secureTextEntry={secure} editable={!disabled}
        autoCapitalize="none" autoCorrect={false} spellCheck={false}
        style={{ flex: 1, minWidth: 0, paddingVertical: 10, paddingHorizontal: 0, borderWidth: 0, outlineWidth: 0, backgroundColor: "transparent", fontSize: 14, color: theme.colors.foreground }}
      />
    </View>
  );
}

function Button({ theme, label, onPress, variant = "secondary", disabled }: {
  theme: Theme; label: string; onPress(): void; variant?: "primary" | "secondary" | "danger"; disabled?: boolean;
}) {
  const primary = variant === "primary";
  const danger = variant === "danger";
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}
      style={(state) => ({
        paddingHorizontal: 16, paddingVertical: 9, borderRadius: 10, alignItems: "center",
        opacity: disabled ? 0.5 : state.pressed ? 0.7 : isHovered(state) ? 0.85 : 1,
        backgroundColor: primary ? theme.colors.accent : danger ? theme.colors.statusDanger : theme.colors.surface2,
      })}
    >
      <Text style={{ fontSize: 14, fontWeight: "600", color: primary || danger ? theme.colors.accentForeground : theme.colors.foreground }}>{label}</Text>
    </Pressable>
  );
}

/** 来源选择：所有选项直接可见并自动换行，不用浮层，因此不会被弹窗边缘裁掉，也不会挤占其他内容。 */
function OptionChips<Value extends string>({ theme, value, options, onChange, disabled }: {
  theme: Theme; value: Value; options: readonly { value: Value; label: string }[]; onChange(value: Value): void; disabled?: boolean;
}) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value} accessibilityRole="radio" accessibilityState={{ selected }} accessibilityLabel={option.label}
            disabled={disabled} onPress={() => onChange(option.value)}
            style={(state) => ({
              flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, borderWidth: 1,
              borderColor: selected ? theme.colors.accent : theme.colors.border,
              backgroundColor: selected || isHovered(state) || state.pressed ? theme.colors.surface2 : theme.colors.surface0,
              opacity: disabled ? 0.6 : 1,
            })}
          >
            {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: selected ? "600" : "400" }}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

interface Draft { suffix: string; label: string; mode: KeyMode; service: string; value: string }

function check(draft: Draft, isNew: boolean, isDefault: boolean, taken: readonly string[]): Errors {
  const errors: Errors = {};
  if (isNew) {
    const error = validateSuffix(draft.suffix, taken);
    if (error) errors.suffix = error;
  }
  const label = validateLabel(draft.label);
  if (label) errors.label = label;
  if (isDefault) return errors;
  if (draft.mode === "keychainRef") {
    const service = validateService(draft.service);
    if (service) errors.service = service;
  }
  const value = validateValue(draft.mode, draft.value);
  if (value) errors.value = value;
  return errors;
}

interface DialogProps {
  theme: Theme;
  account: AccountSummary | null;
  accounts: readonly AccountSummary[];
  keychainAvailable: boolean;
  onClose(): void;
  onSaved(id: string, warning?: string): void;
}

function AccountDialog({ theme, account, accounts, keychainAvailable, onClose, onSaved }: DialogProps) {
  const t = useT();
  const save = useRpc(saveAccount);
  const isNew = account === null;
  const isDefault = account?.isDefault ?? false;
  const taken = useMemo(() => accounts.map((entry) => entry.suffix).filter(Boolean), [accounts]);
  const modes = useMemo(
    () => KEY_MODES.filter((mode) => (isNew ? mode !== "keep" : true) && (keychainAvailable || mode !== "keychainRef")),
    [isNew, keychainAvailable],
  );
  const [draft, setDraft] = useState<Draft>({
    suffix: account?.suffix ?? "",
    label: account?.label ?? "",
    mode: isNew ? (keychainAvailable ? "keychainRef" : "env") : "keep",
    service: account?.keySource === "keychain" ? account.keyDetail ?? "" : "",
    value: "",
  });
  const [touched, setTouched] = useState<Partial<Record<Field, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<{ field: Field; error: FieldError } | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const errors = useMemo(() => check(draft, isNew, isDefault, taken), [draft, isNew, isDefault, taken]);
  const change = useCallback((patch: Partial<Draft>, field?: Field) => {
    setDraft((previous) => ({ ...previous, ...patch }));
    setServerError(null);
    if (field) setTouched((previous) => ({ ...previous, [field]: true }));
  }, []);
  const touch = (field: Field) => () => setTouched((previous) => ({ ...previous, [field]: true }));
  const errorFor = (field: Field): string | null => {
    const fromServer = serverError?.field === field ? serverError.error : null;
    const local = touched[field] || submitted ? errors[field] : undefined;
    const error = fromServer ?? local;
    return error ? errorText(t, error) : null;
  };

  const submit = useCallback(async () => {
    setSubmitted(true);
    if (Object.keys(errors).length > 0 || busy) return;
    setBusy(true); setServerError(null);
    try {
      const result = await save({
        suffix: draft.suffix, label: draft.label, create: isNew, keyMode: isDefault ? "keep" : draft.mode,
        service: draft.service, value: draft.value,
      });
      if (!mounted.current) return;
      if (result.ok) {
        onSaved(result.id, result.warning ? t(`warning.${result.warning.code}`, result.warning.params) : undefined);
        return;
      }
      setServerError({ field: result.field, error: { code: result.code as FieldError["code"], params: result.params } });
    } catch {
      if (mounted.current) setServerError({ field: "general", error: { code: "unknown" } });
    } finally { if (mounted.current) setBusy(false); }
  }, [errors, busy, save, draft, isNew, isDefault, onSaved, t]);

  const keychainMode = draft.mode === "keychainRef";
  const needsValue = draft.mode !== "keep" && draft.mode !== "keychainRef";
  const valueLabel = { inline: "form.apiKey", env: "form.envName", file: "form.filePath" } as const;
  const valuePlaceholder = { env: "form.envPlaceholder", file: "form.filePlaceholder" } as const;
  const secret = draft.mode === "inline";
  const general = serverError?.field === "general" ? errorText(t, serverError.error) : null;

  return (
    <Modal open title={t(isNew ? "form.addTitle" : "form.editTitle")} icon={<Icon name="Users" size={18} color={theme.colors.foreground} />} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 16 }}>
          {isNew ? (
            <FieldBlock theme={theme} label={t("form.suffix")} hint={t("form.suffixHint")} error={errorFor("suffix")}>
              <Input
                theme={theme} prefix={PREFIX} value={draft.suffix} placeholder="b" disabled={busy} invalid={!!errorFor("suffix")}
                onChangeText={(suffix) => change({ suffix }, "suffix")} onBlur={touch("suffix")}
              />
            </FieldBlock>
          ) : (
            <Hint theme={theme}>{t("form.providerId", { id: account?.id ?? "" })}</Hint>
          )}
          <FieldBlock theme={theme} label={t("form.label")} error={errorFor("label")}>
            <Input
              theme={theme} value={draft.label} placeholder={t("form.labelPlaceholder")} disabled={busy} invalid={!!errorFor("label")}
              onChangeText={(label) => change({ label }, "label")} onBlur={touch("label")}
            />
          </FieldBlock>
          {isDefault ? (
            <Hint theme={theme}>{t("form.defaultNote")}</Hint>
          ) : (
            <>
              <FieldBlock theme={theme} label={t("source.label")} hint={t(`source.hint.${draft.mode}`)}>
                <OptionChips
                  theme={theme} value={draft.mode} disabled={busy}
                  options={modes.map((mode) => ({ value: mode, label: t(`source.option.${mode}`) }))}
                  onChange={(mode) => change({ mode, value: "" })}
                />
              </FieldBlock>
              {keychainMode ? (
                <FieldBlock theme={theme} label={t("form.service")} error={errorFor("service")}>
                  <Input
                    theme={theme} value={draft.service} placeholder={t("form.servicePlaceholder")} disabled={busy} invalid={!!errorFor("service")}
                    onChangeText={(service) => change({ service }, "service")} onBlur={touch("service")}
                  />
                </FieldBlock>
              ) : null}
              {needsValue ? (
                <FieldBlock theme={theme} label={t(valueLabel[draft.mode as keyof typeof valueLabel])} error={errorFor("value")}>
                  <Input
                    theme={theme} value={draft.value} secure={secret} disabled={busy} invalid={!!errorFor("value")}
                    placeholder={draft.mode in valuePlaceholder ? t(valuePlaceholder[draft.mode as keyof typeof valuePlaceholder]) : undefined}
                    onChangeText={(value) => change({ value }, "value")} onBlur={touch("value")}
                  />
                </FieldBlock>
              ) : null}
            </>
          )}
          {general ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{general}</Text> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Button theme={theme} label={t("form.cancel")} onPress={onClose} disabled={busy} />
            <Button theme={theme} label={t(busy ? "form.saving" : "form.save")} variant="primary" onPress={submit} disabled={busy} />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

function Avatar({ theme, text }: { theme: Theme; text: string }) {
  return (
    <View style={{ width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.accent }}>
      <Text style={{ color: theme.colors.accentForeground, fontSize: 15, fontWeight: "600" }}>{text}</Text>
    </View>
  );
}

function MenuItem({ theme, icon, label, danger, onPress }: { theme: Theme; icon: string; label: string; danger?: boolean; onPress(): void }) {
  const color = danger ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="menuitem" accessibilityLabel={label} onPress={onPress}
      style={(state) => ({
        flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8,
        backgroundColor: isHovered(state) || state.pressed ? theme.colors.surface2 : "transparent",
      })}
    >
      <Icon name={icon} size={15} color={color} />
      <Text style={{ color, fontSize: 14 }}>{label}</Text>
    </Pressable>
  );
}

interface RowProps {
  theme: Theme; account: AccountSummary; first: boolean; menuOpen: boolean; confirming: boolean; busy: boolean;
  onToggleMenu(): void; onDismissMenu(): void; onEdit(): void; onAskDelete(): void; onCancelDelete(): void; onDelete(): void;
}

function AccountRow({ theme, account, first, menuOpen, confirming, busy, onToggleMenu, onDismissMenu, onEdit, onAskDelete, onCancelDelete, onDelete }: RowProps) {
  const t = useT();
  // 「···」按钮嵌在可点击的整行里：按钮按下时不让同一次点击再触发整行的「编辑」。
  const skipRow = useRef(false);
  const rowRef = useRef<View>(null);
  useDismissOnOutsidePress(menuOpen, rowRef, onDismissMenu);
  const pressMenuButton = () => {
    skipRow.current = true;
    setTimeout(() => { skipRow.current = false; }, 0);
    onToggleMenu();
  };
  return (
    <View ref={rowRef} style={{ borderBottomWidth: 1, borderBottomColor: theme.colors.border, zIndex: menuOpen ? 20 : 0 }}>
      <Pressable
        accessibilityRole="button" accessibilityLabel={`${t("list.edit")} ${account.label}`}
        onPress={() => { if (!skipRow.current) onEdit(); }}
        style={(state) => ({
          flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12,
          borderTopLeftRadius: first ? 11 : 0, borderTopRightRadius: first ? 11 : 0,
          backgroundColor: isHovered(state) || state.pressed || menuOpen ? theme.colors.surface2 : "transparent",
        })}
      >
        <Avatar theme={theme} text={(account.label.trim()[0] ?? "D").toUpperCase()} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{account.label}</Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{`${account.id} · ${summarize(t, account)}`}</Text>
        </View>
        <Pressable
          accessibilityRole="button" accessibilityLabel={t("list.more")} onPress={pressMenuButton}
          style={(state) => ({
            width: 32, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center",
            backgroundColor: menuOpen || isHovered(state) || state.pressed ? theme.colors.border : "transparent",
          })}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 16, fontWeight: "700", letterSpacing: 1 }}>···</Text>
        </Pressable>
      </Pressable>
      {menuOpen ? (
        <View
          style={{
            position: "absolute", right: 14, top: 46, zIndex: 30, minWidth: 160, padding: 4, borderRadius: 12, borderWidth: 1, gap: 2,
            borderColor: theme.colors.border, backgroundColor: theme.colors.surface1,
            shadowColor: "#000", shadowOpacity: 0.3, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 8,
          }}
        >
          {confirming ? (
            <View style={{ padding: 8, gap: 8, width: 260 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>{t("delete.title", { id: account.id })}</Text>
              <Hint theme={theme}>{t("delete.note")}</Hint>
              <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                <Button theme={theme} label={t("delete.cancel")} onPress={onCancelDelete} disabled={busy} />
                <Button theme={theme} label={t("delete.confirm")} variant="danger" onPress={onDelete} disabled={busy} />
              </View>
            </View>
          ) : (
            <>
              <MenuItem theme={theme} icon="Pencil" label={t("list.edit")} onPress={onEdit} />
              {account.isDefault ? null : <MenuItem theme={theme} icon="Trash2" label={t("list.delete")} danger onPress={onAskDelete} />}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function AccountsSettings({ theme }: PluginSurfaceProps) {
  const t = useT();
  const toast = useToast();
  const list = useRpc(listAccounts);
  const remove = useRpc(removeAccount);
  const [data, setData] = useState<{ accounts: AccountSummary[]; keychainAvailable: boolean } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<{ suffix: string; confirming: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await list({});
      if (mounted.current) { setData(next); setLoadFailed(false); }
    } catch {
      if (mounted.current) setLoadFailed(true);
    }
  }, [list]);
  useEffect(() => { void refresh(); }, [refresh]);

  const announce = useCallback((message: string, warning?: string) => {
    setNotice(message);
    toast.show(warning ? `${message} ${warning}` : message, { variant: warning ? "warning" : "success" });
  }, [toast]);

  const onSaved = useCallback((id: string, warning?: string) => {
    setEditing(null);
    announce(t("notice.saved", { id }), warning);
    void refresh();
  }, [announce, refresh, t]);

  const onDelete = useCallback(async (suffix: string) => {
    setBusy(true);
    try {
      const result = await remove({ suffix });
      if (!mounted.current) return;
      setMenu(null);
      if (result.ok) { announce(t("notice.deleted", { id: result.id })); await refresh(); }
      else toast.error(t(errorKey(result.code), result.params));
    } catch {
      if (mounted.current) toast.error(t("error.unknown"));
    } finally { if (mounted.current) setBusy(false); }
  }, [remove, announce, refresh, toast, t]);

  if (!data) {
    return (
      <SettingsSection title={t("screen.title")}>
        {loadFailed ? (
          <View style={{ gap: 10, alignItems: "flex-start" }}>
            <Text style={{ color: theme.colors.statusDanger, fontSize: 14 }}>{t("list.loadFailed")}</Text>
            <Button theme={theme} label={t("list.retry")} onPress={() => void refresh()} />
          </View>
        ) : <Hint theme={theme}>{t("list.loading")}</Hint>}
      </SettingsSection>
    );
  }
  const editingAccount = editing?.kind === "edit" ? data.accounts.find((entry) => entry.suffix === editing.suffix) ?? null : null;
  return (
    <SettingsSection title={t("screen.title")}>
      <View style={{ gap: 12 }}>
        {menu ? (
          <Pressable
            accessibilityRole="button" accessibilityLabel={t("list.closeMenu")} onPress={() => setMenu(null)}
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 10 }}
          />
        ) : null}
        <Hint theme={theme}>{t("list.intro")}</Hint>
        <View style={{ borderWidth: 1, borderRadius: 12, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, zIndex: menu ? 20 : 0 }}>
          {data.accounts.map((account, index) => (
            <AccountRow
              key={account.id} theme={theme} account={account} busy={busy} first={index === 0}
              menuOpen={menu?.suffix === account.suffix} confirming={menu?.suffix === account.suffix && menu.confirming}
              onDismissMenu={() => setMenu(null)}
              onToggleMenu={() => setMenu((current) => (current?.suffix === account.suffix ? null : { suffix: account.suffix, confirming: false }))}
              onEdit={() => { setMenu(null); setEditing({ kind: "edit", suffix: account.suffix }); }}
              onAskDelete={() => setMenu({ suffix: account.suffix, confirming: true })}
              onCancelDelete={() => setMenu(null)}
              onDelete={() => void onDelete(account.suffix)}
            />
          ))}
          <Pressable
            accessibilityRole="button" accessibilityLabel={t("list.add")} onPress={() => { setMenu(null); setEditing({ kind: "new" }); }}
            style={(state) => ({
              flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12,
              borderBottomLeftRadius: 11, borderBottomRightRadius: 11,
              backgroundColor: isHovered(state) || state.pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <View style={{ width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surface2 }}>
              <Icon name="Plus" size={18} color={theme.colors.foreground} />
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{t("list.add")}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("list.addHint")}</Text>
            </View>
          </Pressable>
        </View>
        {notice ? (
          <View style={{ flexDirection: "row", gap: 8, padding: 12, borderRadius: 10, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border }}>
            <Icon name="Info" size={16} color={theme.colors.accent} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{notice}</Text>
              <Hint theme={theme}>{t("notice.reload")}</Hint>
            </View>
          </View>
        ) : null}
      </View>
      {editing && (editing.kind === "new" || editingAccount) ? (
        <AccountDialog
          key={editing.kind === "new" ? "new" : editing.suffix} theme={theme} account={editingAccount}
          accounts={data.accounts} keychainAvailable={data.keychainAvailable}
          onClose={() => setEditing(null)} onSaved={onSaved}
        />
      ) : null}
    </SettingsSection>
  );
}
