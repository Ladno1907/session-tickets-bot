import { InlineKeyboard } from 'grammy';
import { MyContext } from '../types/context.js';

/** Результат обработки коллбэка подтверждения действия. */
export type ConfirmationCallbackResult =
  | { state: 'none' }
  | { state: 'pending'; actionKey: string }
  | { state: 'cancelled' }
  | { state: 'confirmed'; actionKey: string };

/**
 * Добавляет в инлайн-клавиатуру кнопку с двухэтапным подтверждением на месте:
 * - в обычном состоянии рисует кнопку `label` (`confirm_ask:<actionKey>`);
 * - после первого нажатия заменяет её на ряд `[ ⚠️ Подтвердить | ❌ Отмена ]`.
 */
export function appendConfirmableButton(
  keyboard: InlineKeyboard,
  ctx: MyContext,
  actionKey: string,
  label: string,
  confirmLabel: string = '⚠️ Подтвердить'
): InlineKeyboard {
  if (ctx.session.meta?.pendingConfirmKey === actionKey) {
    return keyboard
      .text(confirmLabel, `confirm_yes:${actionKey}`)
      .text('❌ Отмена', 'confirm_cancel')
      .row();
  }

  return keyboard.text(label, `confirm_ask:${actionKey}`).row();
}

/**
 * Проверяет и обрабатывает системные коллбэки подтверждения (`confirm_ask:*`, `confirm_cancel`, `confirm_yes:*`).
 * Если коллбэк относится к подтверждению — отвечает на callbackQuery и возвращает актуальное состояние.
 */
export async function handleConfirmationCallback(
  ctx: MyContext
): Promise<ConfirmationCallbackResult> {
  const data = ctx.callbackQuery?.data;
  if (!data) return { state: 'none' };

  if (data.startsWith('confirm_ask:')) {
    await ctx.answerCallbackQuery();
    const actionKey = data.slice('confirm_ask:'.length);
    ctx.session.meta.pendingConfirmKey = actionKey;
    return { state: 'pending', actionKey };
  }

  if (data === 'confirm_cancel') {
    await ctx.answerCallbackQuery();
    delete ctx.session.meta.pendingConfirmKey;
    return { state: 'cancelled' };
  }

  if (data.startsWith('confirm_yes:')) {
    await ctx.answerCallbackQuery();
    const actionKey = data.slice('confirm_yes:'.length);
    delete ctx.session.meta.pendingConfirmKey;
    return { state: 'confirmed', actionKey };
  }

  return { state: 'none' };
}

/**
 * Сбрасывает активное состояние ожидания подтверждения в сессии пользователя.
 */
export function clearPendingConfirmation(ctx: MyContext): void {
  if (ctx.session.meta) {
    delete ctx.session.meta.pendingConfirmKey;
  }
}

