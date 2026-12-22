/**
 * Web 聊天侧栏。Dashboard 上浮覆盖图表；其他页面仍并排占宽。
 * 头部只显示当前助理，不再切换类型。
 */
import { View, Text, StyleSheet, TouchableOpacity, Platform, Image } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useChatPanel, type ChatPanelType } from '../contexts/ChatPanelContext';
import { ChatToLogContent } from '../app/chat-to-log';
import { getAssistantInfo } from '@/lib/assistant-config';

const PANEL_WIDTH = 420;

const PANEL_NATIVE_ID = 'web-chat-panel';

/** effectiveType: 由当前路由决定，保证在 Clients 页一定显示 Client Assistant，不串成 Expenses */
export default function WebChatPanel(props: { effectiveType?: ChatPanelType; floating?: boolean }) {
  const chatPanel = useChatPanel();

  if (Platform.OS !== 'web' || !chatPanel?.open) return null;

  const { type, closePanel } = chatPanel;
  const displayType = props.effectiveType ?? type ?? 'unified';
  const assistant = getAssistantInfo(displayType);

  return (
    <View
      nativeID={PANEL_NATIVE_ID}
      // @ts-expect-error web DOM id — used by clipboard paste targeting
      id={PANEL_NATIVE_ID}
      style={[styles.panel, props.floating ? styles.panelFloating : styles.panelPinned]}
      collapsable={false}
    >
      <View style={styles.header}>
        <View style={styles.headerAssistant}>
          <Image source={assistant.avatar} style={styles.headerAvatar} resizeMode="cover" />
          <View style={styles.headerNameBlock}>
            <Text style={styles.headerNickname}>{assistant.nickname}</Text>
            <Text style={styles.headerRole}>{assistant.role}</Text>
          </View>
        </View>
        <TouchableOpacity style={styles.iconButton} onPress={closePanel}>
          <Ionicons name="close" size={24} color="#2D3436" />
        </TouchableOpacity>
      </View>
      <View style={styles.body}>
        <ChatToLogContent key={displayType} voucherType={displayType} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    width: PANEL_WIDTH,
    backgroundColor: '#fff',
    flexDirection: 'column',
    borderLeftWidth: 1,
    borderLeftColor: '#E9ECEF',
    shadowColor: '#000',
    shadowOffset: { width: -6, height: 0 },
    shadowOpacity: 0.1,
    shadowRadius: 12,
    elevation: 8,
  },
  panelFloating: {
    position: 'absolute',
    right: 0,
    top: 0,
    bottom: 0,
    zIndex: 1000,
    shadowColor: '#000',
    shadowOffset: { width: -4, height: 0 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 16,
  },
  panelPinned: {
    flexShrink: 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 0,
    minHeight: 64,
    borderBottomWidth: 1,
    borderBottomColor: '#E9ECEF',
    position: 'relative',
    overflow: 'visible',
    zIndex: 10,
  },
  headerAssistant: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    minWidth: 0,
    gap: 10,
  },
  headerAvatar: {
    width: 100,
    height: 100,
    borderRadius: 50,
    marginBottom: -50,
    zIndex: 11,
  },
  headerNameBlock: {
    flex: 1,
    minWidth: 0,
  },
  headerNickname: {
    fontSize: 15,
    fontWeight: '600',
    color: '#2D3436',
  },
  headerRole: {
    fontSize: 11,
    color: '#636E72',
    marginTop: 1,
  },
  iconButton: {
    padding: 4,
  },
  body: {
    flex: 1,
    minHeight: 0,
    zIndex: 0,
  },
});

export { PANEL_WIDTH };
