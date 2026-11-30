// PM2 process configuration for binance_custom_bot with crash-loop protection.
// Alternative to systemd (deploy/binance-bot.service) for VPS operators using PM2.
//
// Crash-loop breaker:
//   If a config/credential error causes boot failures, PM2 halts retries after
//   5 fast restarts (`max_restarts: 5`, `min_uptime: '30s'`) instead of looping
//   indefinitely and exhausting Binance API weight limits.

module.exports = {
  apps: [
    {
      name: 'binance-custom-bot',
      script: 'main.py',
      interpreter: './venv/bin/python3',
      cwd: '..',
      max_memory_restart: '2G',
      max_restarts: 5,
      min_uptime: '30s',
      restart_delay: 3000,
      watch: false,
      env: {
        PYTHONUNBUFFERED: '1',
        ENVIRONMENT: 'production',
      },
      error_file: './data/pm2-error.log',
      out_file: './data/pm2-out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
