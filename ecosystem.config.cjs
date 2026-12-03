// pm2 process definition. No interpreter is set, so pm2 runs the app with
// the same node that runs the pm2 daemon (the nvm-managed Node in prod).
module.exports = {
  apps: [
    {
      name: 'obs-discord-control',
      script: 'app.js',
      cwd: __dirname,
    },
  ],
};
