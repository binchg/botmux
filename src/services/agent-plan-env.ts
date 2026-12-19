/** 仅用于额度和价表探测；内网直连，外部仍沿用机器人代理，不修改父进程。 */
export function agentPlanProbeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  // PM2 的 IPC 描述符不属于普通 spawn 子进程，Node CLI 继承后可能在退出时崩溃。
  delete env.NODE_CHANNEL_FD;
  delete env.NODE_CHANNEL_SERIALIZATION_MODE;
  const bypass = new Set([...(base.NO_PROXY ?? '').split(','), ...(base.no_proxy ?? '').split(','),
    'localhost', '127.0.0.1', '::1', 'byted.org', '.byted.org', 'bytedance.net', '.bytedance.net']
    .map(value => value.trim()).filter(Boolean));
  env.NO_PROXY = env.no_proxy = [...bypass].join(',');
  return env;
}
