// Settings come from the server's environment only. Nothing secret is stored in the code.
// SAFE MODE is the default: while it is on, nothing leaves this server. No timed jobs, no broker
// sessions, no Telegram, push or email. It only turns off when LIVE_MODE=true is set on purpose.
export type Config = {
  port: number; appId: string; jwtSecret: string; databaseUrl: string;
  liveMode: boolean; allowRegister: boolean; allowedOrigins: string[]; publicUrl: string;
};
export function loadConfig(env = process.env): Config {
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`missing setting ${k}`); return v; };
  return {
    port: Number(env.PORT || 8080),
    appId: env.APP_ID || "thesystem",
    jwtSecret: need("JWT_SECRET"),
    databaseUrl: need("DATABASE_URL"),
    liveMode: env.LIVE_MODE === "true",
    allowRegister: env.LIVE_MODE === "true" || env.ALLOW_REGISTER === "true",
    allowedOrigins: (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
    publicUrl: env.PUBLIC_URL || (env.PUBLIC_HOST ? `https://${env.PUBLIC_HOST}` : ""),
  };
}
/** Every outbound action (broker, Telegram, push, email) must pass through this gate. */
export function assertLive(cfg: Config, what: string) {
  if (!cfg.liveMode) throw Object.assign(new Error(`blocked in safe mode: ${what}`), { status: 503, safeMode: true });
}
