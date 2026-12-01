module.exports = {
  apps: [
    {
      name: "cf-solver",
      script: "app.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      watch: false,
      max_memory_restart: "900M",
      min_uptime: "20s",
      max_restarts: 200,
      restart_delay: 2000,
      exp_backoff_restart_delay: 200,
      kill_timeout: 5000,
      env: {
        NODE_ENV: "production",
        PORT: 9898,
        DOMAIN: "solver.marxg.us.ci"
      }
    }
  ]
};
