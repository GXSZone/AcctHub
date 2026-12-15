/**
 * 代理角色专属通知同步与直属下级弹窗桥接层（按需懒加载，避免普通访客首屏加载 agent 查询与 20KB 代理字典）
 */

import { useEffect } from 'react';
import { useAgentNoticesQuery } from '../queries/agent.queries';
import type { Announcement, UserProfile } from '../types';
import { DownlineGlobalPopupHost } from './DownlineGlobalPopupHost';

interface AgentSessionBridgeProps {
  user: UserProfile;
  welcomePopupOpen: boolean;
  onSyncUpstreamNotices: (notices: Announcement[]) => void;
}

export function AgentSessionBridge({
  user,
  welcomePopupOpen,
  onSyncUpstreamNotices,
}: AgentSessionBridgeProps) {
  const noticesQuery = useAgentNoticesQuery(user.role === 'agent', user.id);

  useEffect(() => {
    onSyncUpstreamNotices(noticesQuery.data?.upstream_notices ?? []);
  }, [noticesQuery.data?.upstream_notices, onSyncUpstreamNotices]);

  useEffect(() => {
    return () => onSyncUpstreamNotices([]);
  }, [onSyncUpstreamNotices]);

  return <DownlineGlobalPopupHost user={user} welcomePopupOpen={welcomePopupOpen} />;
}
