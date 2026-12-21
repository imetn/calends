// 通知渠道入口：按渠道类型委托给 worker/integrations/channels.ts 的静态注册表。
// 各渠道的消息格式、请求地址、请求头与成功判定都在适配器里，这里只负责分派。
import type { Channel } from '../shared/types.ts';
import type { Env } from './env.ts';
import { channelAdapter } from './integrations/channels.ts';
import type { Digest } from './notify.ts';

/** 发一份提醒到一个渠道；失败时抛错，由调用方记录。未知类型不发送（与旧版 switch 无匹配分支时一致） */
export async function sendTo(env: Env, c: Channel, d: Digest): Promise<void> {
  await channelAdapter(c.kind)?.send(env, c, d);
}
