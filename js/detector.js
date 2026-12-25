// 사람 인식 담당. 구글의 MediaPipe(이미 학습된 모델)를 인터넷에서 불러옵니다.

const VERSION = '0.10.35';
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}`;

// 첫 번째 주소가 안 되면 두 번째 주소를 시도
const MODEL_URLS = [
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
  'https://huggingface.co/litert-community/MediaPipe-PoseLandmarker-Lite/resolve/main/pose_landmarker_lite.task',
];

export async function createDetector() {
  const { FilesetResolver, PoseLandmarker } = await import(`${CDN}/vision_bundle.mjs`);
  const fileset = await FilesetResolver.forVisionTasks(`${CDN}/wasm`);

  let lastError;
  // GPU(그래픽 칩)를 먼저 쓰고, 안 되는 폰은 CPU로
  for (const delegate of ['GPU', 'CPU']) {
    for (const modelAssetPath of MODEL_URLS) {
      try {
        const landmarker = await PoseLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath, delegate },
          runningMode: 'VIDEO',
          numPoses: 4,
        });
        return {
          delegate,
          detect: (source, timeMs) => landmarker.detectForVideo(source, timeMs).landmarks,
        };
      } catch (error) {
        lastError = error;
      }
    }
  }
  throw lastError;
}
