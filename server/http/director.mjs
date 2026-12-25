export function installDirector(app, provider) {
  const post = (path, handle) =>
    app.post('/api/director/' + path, (req, res) => {
      const desk = provider(req);
      const data = handle(desk, req.body || {});
      res.json({ ok: true, data });
    });
  post('squad', (desk, { rooms, config }) => {
    if (!Array.isArray(rooms)) throw Error('缺少参赛阵容');
    return desk.setSquad(rooms, config);
  });
  post('manual-override', (desk, { roomId }) => desk.notifyManualOverride(roomId));
  post('resume', desk => desk.resumeAutoDirector());
}
