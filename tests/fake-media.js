// ТОЛЬКО ДЛЯ ТЕСТОВОГО СТЕНДА. В расширение не входит.
// Синтетические «камера» и «микрофон», чтобы проверить логику без настоящих устройств:
// цветной кадр с подписью и бегущей полоской + звуковая дорожка.
// По умолчанию дорожка беззвучная; тон заданной частоты слышен только при tone: true
// (он идёт в колонки, поэтому включайте его только для проверки звука).
window.makeFakeStream = function makeFakeStream({ video = true, audio = true, label, color, freq, tone = false }) {
  const out = new MediaStream();
  if (video) {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const g = canvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
      g.fillStyle = color;
      g.fillRect(0, 0, 640, 480);
      g.fillStyle = '#fff';
      g.font = 'bold 60px sans-serif';
      g.textAlign = 'center';
      g.fillText(label, 320, 250);
      g.fillRect((frame++ * 8) % 640, 400, 60, 30);
    }, 33);
    out.addTrack(canvas.captureStream(30).getVideoTracks()[0]);
  }
  if (audio) {
    const ac = new AudioContext();
    const osc = ac.createOscillator();
    osc.frequency.value = freq;
    const dst = ac.createMediaStreamDestination();
    if (tone) osc.connect(dst);
    osc.start();
    ac.resume();
    out.addTrack(dst.stream.getAudioTracks()[0]);
  }
  return out;
};

window.installFakeMedia = function installFakeMedia(opts) {
  navigator.mediaDevices.getUserMedia = async (c) =>
    window.makeFakeStream({ ...opts, video: !!(c && c.video), audio: !!(c && c.audio) });
};
