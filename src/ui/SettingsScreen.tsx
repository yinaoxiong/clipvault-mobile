import React, { useEffect, useState } from 'react'
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import type { MobileSyncConfig } from '../core/types'
import type { ThemePalette } from '../theme/tokens'
import { validateWebDavForm } from './model'

interface SettingsScreenProps {
  theme: ThemePalette
  initialConfig: MobileSyncConfig | null
  deviceId: string
  onTestConnection: (config: MobileSyncConfig) => Promise<{ vaultExists: boolean }>
  onSaveConfig: (config: MobileSyncConfig) => Promise<void>
}

export function SettingsScreen({
  theme,
  initialConfig,
  deviceId,
  onTestConnection,
  onSaveConfig,
}: SettingsScreenProps) {
  const [endpoint, setEndpoint] = useState(initialConfig?.endpoint ?? '')
  const [prefix, setPrefix] = useState(initialConfig !== null ? initialConfig.prefix : 'clipvault')
  const [username, setUsername] = useState(initialConfig?.username ?? '')
  const [password, setPassword] = useState(initialConfig?.password ?? '')
  const [passphrase, setPassphrase] = useState(initialConfig?.passphrase ?? '')
  const [showPass, setShowPass] = useState(false)
  const [showPhrase, setShowPhrase] = useState(false)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  useEffect(() => {
    if (!initialConfig) return
    setEndpoint(initialConfig.endpoint)
    setPrefix(initialConfig.prefix)
    setUsername(initialConfig.username)
    setPassword(initialConfig.password)
    setPassphrase(initialConfig.passphrase)
  }, [initialConfig])

  const buildForm = (): MobileSyncConfig => ({
    endpoint: endpoint.trim(),
    prefix: prefix.trim(),
    username: username.trim(),
    password,
    passphrase,
  })

  const handleTest = async () => {
    const form = buildForm()
    const validationErr = validateWebDavForm(form)
    if (validationErr) {
      setBanner({ kind: 'err', text: validationErr })
      return
    }
    setTesting(true)
    setBanner(null)
    try {
      const res = await onTestConnection(form)
      setBanner({
        kind: 'ok',
        text: res.vaultExists
          ? '连接成功，vault.json 加密主口令校验通过！'
          : 'WebDAV 连接成功，但该前缀下尚未找到 vault.json（请先在桌面端开启同步）。',
      })
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '连接测试失败',
      })
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    const form = buildForm()
    const validationErr = validateWebDavForm(form)
    if (validationErr) {
      setBanner({ kind: 'err', text: validationErr })
      return
    }
    setSaving(true)
    setBanner(null)
    try {
      await onSaveConfig(form)
      setBanner({ kind: 'ok', text: '配置已加密写入 Android Keystore，已触发同步。' })
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '保存设置失败',
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.bg }]}>
      <View style={[styles.header, { backgroundColor: theme.surface, borderBottomColor: theme.edge }]}>
        <Text style={[styles.headerTitle, { color: theme.ink }]}>同步设置</Text>
        <Text style={[styles.deviceBadge, { color: theme.muted }]} numberOfLines={1}>
          设备 ID：{deviceId || '初始化中…'}
        </Text>
      </View>

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {/* WebDAV Form Card */}
        <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.edge }]}>
          <Text style={[styles.sectionTitle, { color: theme.ink }]}>WebDAV 端到端加密同步</Text>
          <Text style={[styles.sectionSub, { color: theme.muted }]}>
            支持系统与 Bitwarden 自动填充；非本机带认证地址强制 HTTPS。
          </Text>

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: theme.inkSecondary }]}>WebDAV 服务器地址</Text>
            <TextInput
              testID="input-webdav-url"
              accessibilityLabel="input-webdav-url"
              value={endpoint}
              onChangeText={setEndpoint}
              placeholder="https://webdav.example.com/dav"
              placeholderTextColor={theme.muted}
              style={[styles.input, { backgroundColor: theme.field, borderColor: theme.edge, color: theme.ink }]}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              autoComplete="url"
              textContentType="URL"
              importantForAutofill="yes"
            />
          </View>

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: theme.inkSecondary }]}>远端目录前缀（留空为根目录）</Text>
            <TextInput
              testID="input-webdav-prefix"
              accessibilityLabel="input-webdav-prefix"
              value={prefix}
              onChangeText={setPrefix}
              placeholder="clipvault"
              placeholderTextColor={theme.muted}
              style={[styles.input, { backgroundColor: theme.field, borderColor: theme.edge, color: theme.ink }]}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: theme.inkSecondary }]}>用户名</Text>
            <TextInput
              testID="input-webdav-username"
              accessibilityLabel="input-webdav-username"
              value={username}
              onChangeText={setUsername}
              placeholder="WebDAV 用户名"
              placeholderTextColor={theme.muted}
              style={[styles.input, { backgroundColor: theme.field, borderColor: theme.edge, color: theme.ink }]}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="username"
              textContentType="username"
              importantForAutofill="yes"
            />
          </View>

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: theme.inkSecondary }]}>应用密码</Text>
            <View style={[styles.secretRow, { backgroundColor: theme.field, borderColor: theme.edge }]}>
              <TextInput
                testID="input-webdav-password"
                accessibilityLabel="input-webdav-password"
                value={password}
                onChangeText={setPassword}
                placeholder="WebDAV 应用密码"
                placeholderTextColor={theme.muted}
                style={[styles.secretInput, { color: theme.ink }]}
                secureTextEntry={!showPass}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="password"
                textContentType="password"
                importantForAutofill="yes"
              />
              <Pressable onPress={() => setShowPass((v) => !v)} hitSlop={8}>
                <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>
                  {showPass ? '隐藏' : '显示'}
                </Text>
              </Pressable>
            </View>
          </View>

          <View style={styles.fieldGroup}>
            <Text style={[styles.label, { color: theme.inkSecondary }]}>端到端加密主口令（与电脑一致）</Text>
            <View style={[styles.secretRow, { backgroundColor: theme.field, borderColor: theme.edge }]}>
              <TextInput
                testID="input-webdav-passphrase"
                accessibilityLabel="input-webdav-passphrase"
                value={passphrase}
                onChangeText={setPassphrase}
                placeholder="输入同步加密主口令"
                placeholderTextColor={theme.muted}
                style={[styles.secretInput, { color: theme.ink }]}
                secureTextEntry={!showPhrase}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType="none"
                importantForAutofill="no"
              />
              <Pressable onPress={() => setShowPhrase((v) => !v)} hitSlop={8}>
                <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '600' }}>
                  {showPhrase ? '隐藏' : '显示'}
                </Text>
              </Pressable>
            </View>
          </View>

          {banner ? (
            <View
              testID="settings-banner"
              accessibilityLabel="settings-banner"
              style={[
                styles.banner,
                {
                  backgroundColor: banner.kind === 'ok' ? theme.okSoft : theme.dangerSoft,
                  borderColor: banner.kind === 'ok' ? theme.ok : theme.danger,
                },
              ]}
            >
              <Text style={{ color: banner.kind === 'ok' ? theme.okInk : theme.danger, fontSize: 12.5 }}>
                {banner.text}
              </Text>
            </View>
          ) : null}

          <View style={styles.btnRow}>
            <Pressable
              testID="btn-test-webdav"
              accessibilityLabel="btn-test-webdav"
              disabled={testing || saving}
              style={[styles.btnOutline, { borderColor: theme.edgeStrong, backgroundColor: theme.surface }]}
              onPress={() => void handleTest()}
            >
              {testing ? (
                <ActivityIndicator size="small" color={theme.accent} />
              ) : (
                <Text style={[styles.btnOutlineText, { color: theme.ink }]}>测试连接</Text>
              )}
            </Pressable>
            <Pressable
              testID="btn-save-settings"
              accessibilityLabel="btn-save-settings"
              disabled={testing || saving}
              style={[styles.btnPrimary, { backgroundColor: theme.accent }]}
              onPress={() => void handleSave()}
            >
              {saving ? (
                <ActivityIndicator size="small" color="#ffffff" />
              ) : (
                <Text style={styles.btnPrimaryText}>保存设置</Text>
              )}
            </Pressable>
          </View>
        </View>

        {/* Keystore & Privacy Card */}
        <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.edge }]}>
          <Text style={[styles.sectionTitle, { color: theme.ink }]}>安全与权限说明</Text>
          <Text style={[styles.infoLine, { color: theme.inkSecondary }]}>
            • WebDAV 密码与端到端加密主口令经 Android Keystore（AES-256-GCM）硬件保护加密保存，不落明文。
          </Text>
          <Text style={[styles.infoLine, { color: theme.inkSecondary }]}>
            • 零冗余权限：不申请相机、相册读取、无障碍或悬浮窗权限；保存图片走系统 MediaStore 零权限写入。
          </Text>
          <Text style={[styles.infoLine, { color: theme.inkSecondary }]}>
            • 敏感剪贴板内容（含密码管理器标记的条目）自动跳过，永不上传云端。
          </Text>
        </View>

        {/* Quick Settings Tile Guide Card */}
        <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.edge }]}>
          <Text style={[styles.sectionTitle, { color: theme.ink }]}>开启 1 秒下拉快捷磁贴</Text>
          <Text style={[styles.infoLine, { color: theme.inkSecondary }]}>
            1. 从屏幕顶部下拉两次打开 Android 快捷开关面板，点右上角「编辑」图标。
          </Text>
          <Text style={[styles.infoLine, { color: theme.inkSecondary }]}>
            2. 找到「发到 ClipVault」磁贴并拖入常用区域。
          </Text>
          <Text style={[styles.infoLine, { color: theme.inkSecondary }]}>
            3. 以后在任意 App 复制内容后下拉点一下，即可弹出 0.2 秒透明窗加密发给电脑，无需打开主界面；也支持在任意 App 选中文字或图片点「分享 → 发送到 ClipVault」。
          </Text>
        </View>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
    gap: 2,
  },
  headerTitle: { fontSize: 17, fontWeight: '700' },
  deviceBadge: { fontSize: 11.5 },
  body: { padding: 12, gap: 12, paddingBottom: 28 },
  card: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  sectionTitle: { fontSize: 14.5, fontWeight: '700' },
  sectionSub: { fontSize: 12, lineHeight: 18 },
  fieldGroup: { gap: 5 },
  label: { fontSize: 12, fontWeight: '600' },
  input: {
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 11,
    fontSize: 13.5,
  },
  secretRow: {
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 11,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  secretInput: { flex: 1, fontSize: 13.5, paddingVertical: 0 },
  banner: {
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  btnRow: { flexDirection: 'row', gap: 10, marginTop: 4 },
  btnOutline: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnOutlineText: { fontSize: 13.5, fontWeight: '600' },
  btnPrimary: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnPrimaryText: { color: '#ffffff', fontSize: 13.5, fontWeight: '700' },
  infoLine: { fontSize: 12.5, lineHeight: 19 },
})
