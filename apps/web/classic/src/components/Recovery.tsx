import { Component, type ReactNode } from 'react';
import { getStoredLocale } from '../i18n';

const labels = {
  'zh-CN': [
    '部分内容无法加载，已提交的操作请先查单。',
    '重新加载',
    '关闭',
    '暂时无法核实库存和价格，以下商品仅供浏览。',
    '拼团信息暂不可用，普通购买仍可使用。',
    '已在本机退出，服务器未确认注销。请在账号安全中检查其他会话。',
    '重试',
    '无法加入这个拼团。请重试或明确选择普通购买。',
    '按普通价购买',
  ],
  'zh-TW': [
    '部分內容無法載入，已提交的操作請先查單。',
    '重新載入',
    '關閉',
    '暫時無法核實庫存和價格，以下商品僅供瀏覽。',
    '拼團資訊暫不可用，仍可普通購買。',
    '已在本機登出，伺服器未確認登出。請在帳號安全中檢查其他工作階段。',
    '重試',
    '無法加入此拼團。請重試或選擇普通購買。',
    '按普通價購買',
  ],
  en: [
    'Some content could not load. Check submitted orders before retrying.',
    'Reload',
    'Close',
    'Stock and prices are unverified. Preview only.',
    'Group offers are unavailable. Regular purchases are still available.',
    'Signed out locally. Server sign-out was not confirmed. Check your account sessions.',
    'Retry',
    'This group is unavailable. Retry or choose the regular price.',
    'Use regular price',
  ],
  ja: [
    '一部の内容を読み込めません。送信済みの注文を確認してください。',
    '再読み込み',
    '閉じる',
    '在庫と価格は未確認です。閲覧のみ可能です。',
    '共同購入を取得できません。通常購入は可能です。',
    '端末からログアウトしました。サーバーでの終了を確認できません。セッションをご確認ください。',
    '再試行',
    'このグループには参加できません。再試行するか通常購入を選んでください。',
    '通常価格で購入',
  ],
  ko: [
    '일부 내용을 불러올 수 없습니다. 제출한 주문을 먼저 확인하세요.',
    '새로고침',
    '닫기',
    '재고와 가격을 확인할 수 없습니다. 미리 보기 전용입니다.',
    '공동 구매 정보를 불러올 수 없습니다. 일반 구매는 가능합니다.',
    '이 기기에서 로그아웃했습니다. 서버 로그아웃을 확인하지 못했습니다. 계정 세션을 확인하세요.',
    '다시 시도',
    '이 공동구매에 참여할 수 없습니다. 재시도하거나 일반 구매를 선택하세요.',
    '일반 가격으로 구매',
  ],
} as const;
export const recoveryText = (locale: keyof typeof labels) => labels[locale];

export class Recovery extends Component<{
  children: ReactNode;
  dismiss?: () => void;
  onFailure?: () => void;
}> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.onFailure?.();
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    const [message, reload, close] = labels[getStoredLocale()];
    const dismiss = this.props.dismiss;
    return (
      <div
        role="alert"
        className={`paper-card mx-auto max-w-lg space-y-4 rounded-2xl p-5 text-sm ${dismiss ? 'fixed inset-x-4 top-24 z-[96]' : 'my-8'}`}
      >
        <p>{message}</p>
        <div className="flex flex-wrap gap-3">
          <button type="button" className="acct-btn-primary" onClick={() => location.reload()}>
            {reload}
          </button>
          {dismiss && (
            <button type="button" className="acct-btn-secondary" onClick={dismiss}>
              {close}
            </button>
          )}
        </div>
      </div>
    );
  }
}
