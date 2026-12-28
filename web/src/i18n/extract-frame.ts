export const extractFrameCopy = {
  'zh-CN': {
    menu: '截帧到画布', current: '截取当前帧', first: '截取首帧', last: '截取尾帧', last_continue_video: '尾帧接力生视频',
    firstLabel: '首帧', lastLabel: '尾帧', next: '续拍', view: '查看节点', busy: '正在截帧…', saved: '已截帧到画布',
    failed: '截帧失败，请检查视频文件或 FFmpeg 环境', unavailable: '截帧需要 FFmpeg 和 FFprobe',
    changed: '源视频已变化，截帧已保存到资产库', upload: '视频上传完成后可截帧', seek: '请等待画面加载完成',
    connected: '已创建续拍节点，并将尾帧连为首帧', switched: '已切换图生视频模型',
  },
  'en-US': {
    menu: 'Extract frame to canvas', current: 'Extract current frame', first: 'Extract first frame', last: 'Extract last frame',
    last_continue_video: 'Continue video from last frame', firstLabel: 'First Frame', lastLabel: 'Last Frame', next: 'Next Shot',
    view: 'View node', busy: 'Extracting frame…', saved: 'Frame added to canvas', failed: 'Could not extract frame. Check the video and FFmpeg.',
    unavailable: 'Frame extraction requires FFmpeg and FFprobe.', changed: 'Source changed. Frame saved to assets.',
    upload: 'Wait for the video upload to finish.', seek: 'Wait for the frame to load.',
    connected: 'Next shot created with the last frame as its first frame.', switched: 'Switched image-to-video model',
  },
  'ja-JP': {
    menu: 'キャンバスにフレームを抽出', current: '現在のフレームを抽出', first: '最初のフレームを抽出', last: '最後のフレームを抽出',
    last_continue_video: '最後のフレームから動画を続ける', firstLabel: '最初のフレーム', lastLabel: '最後のフレーム', next: '次のカット',
    view: 'ノードを表示', busy: '抽出中…', saved: 'キャンバスに追加しました', failed: '動画ファイルと FFmpeg を確認してください。',
    unavailable: 'FFmpeg と FFprobe が必要です。', changed: '元の動画が変更されたため、素材に保存しました。',
    upload: 'アップロード完了後に抽出できます。', seek: '画面の読み込みをお待ちください。',
    connected: '最後のフレームを開始フレームとして次のカットを作成しました。', switched: '動画モデルを切り替えました',
  },
  'ko-KR': {
    menu: '캔버스에 프레임 추출', current: '현재 프레임 추출', first: '첫 프레임 추출', last: '마지막 프레임 추출',
    last_continue_video: '마지막 프레임에서 영상 이어 만들기', firstLabel: '첫 프레임', lastLabel: '마지막 프레임', next: '다음 샷',
    view: '노드 보기', busy: '프레임 추출 중…', saved: '캔버스에 프레임을 추가했습니다', failed: '동영상 파일과 FFmpeg를 확인하세요.',
    unavailable: 'FFmpeg와 FFprobe가 필요합니다.', changed: '원본이 변경되어 프레임을 에셋에 저장했습니다.',
    upload: '업로드가 끝나면 추출할 수 있습니다.', seek: '화면이 로드될 때까지 기다려 주세요.',
    connected: '마지막 프레임을 첫 프레임으로 연결해 다음 샷을 만들었습니다.', switched: '동영상 모델을 변경했습니다',
  },
};
