// 把会话接到真实的隐藏帧上：沿用卡片沙箱的三级降级链，外面套一层会话信封。
import { framePort, onSandboxReset, workerFrame } from './sandbox.ts';
import { envelopeLink, SessionPool, type CallHandler, type PluginHost } from './SurfaceSession.ts';

export interface PluginSource {
  pluginId: string;
  /** 取入口脚本（调用方负责哈希核对） */
  source: () => Promise<string>;
  handlers: Record<string, CallHandler>;
  /** 插件自己的文案；连接时取一次 */
  strings?: () => Promise<Record<string, string>>;
  /** 强制走第三级宿主页（验证用） */
  host?: boolean;
}

export function framePluginHost(plugin: PluginSource): PluginHost {
  return {
    pluginId: plugin.pluginId,
    handlers: plugin.handlers,
    async connect(sid, onMessage) {
      const [frame, source, strings] = await Promise.all([workerFrame(plugin.pluginId, { host: plugin.host }), plugin.source(), plugin.strings?.()]);
      const level = frame.mode === 'host' ? 'worker-host' : `sandbox-${frame.worker}`;
      return envelopeLink(framePort(frame), { sid, nonce: frame.nonce, source, strings, level }, onMessage);
    },
  };
}

/** 一页一个会话池：停用插件与页面进出后台都在这里接上 */
export function createSessionPool(): SessionPool {
  const pool = new SessionPool();
  onSandboxReset((pluginId) => pool.stop(pluginId));
  document.addEventListener('visibilitychange', () => pool.setPageHidden(document.hidden));
  return pool;
}
