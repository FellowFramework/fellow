/** Every text the element shows. Pass your own through the `labels` property; missing keys keep the default. */
export interface AskLabels {
  question: string
  placeholder: string
  submit: string
  searching: string
  loadingModel: string
  /** `{percent}` is replaced. */
  downloadingModel: string
  /** `{sections}` is replaced by the titles of the sections used. */
  answered: string
  noModel: string
  modelFailed: string
  nothing: string
  unavailable: string
}

export const LABELS: Record<string, AskLabels> = {
  en: {
    question: 'Your question',
    placeholder: 'Ask a question…',
    submit: 'Ask',
    searching: 'Looking it up…',
    loadingModel: 'Waking the on-device model…',
    downloadingModel: 'Downloading the on-device model: {percent}%. This happens once.',
    answered: 'Answered on your device · from {sections}',
    noModel: 'No built-in model in this browser, so here are the matching sections, word for word:',
    modelFailed: 'The on-device model could not answer, so here are the matching sections:',
    nothing: 'Nothing matches that. Try other words.',
    unavailable: 'The content could not be loaded.',
  },
  pt: {
    question: 'Sua pergunta',
    placeholder: 'Faça uma pergunta…',
    submit: 'Perguntar',
    searching: 'Procurando…',
    loadingModel: 'Acordando o modelo do dispositivo…',
    downloadingModel: 'Baixando o modelo do dispositivo: {percent}%. Isso acontece uma vez.',
    answered: 'Respondido no seu dispositivo · a partir de {sections}',
    noModel: 'Este navegador não tem modelo embutido; estes são os trechos encontrados, palavra por palavra:',
    modelFailed: 'O modelo do dispositivo não conseguiu responder; estes são os trechos encontrados:',
    nothing: 'Nada encontrado para isso. Tente outras palavras.',
    unavailable: 'Não foi possível carregar o conteúdo.',
  },
  es: {
    question: 'Tu pregunta',
    placeholder: 'Haz una pregunta…',
    submit: 'Preguntar',
    searching: 'Buscando…',
    loadingModel: 'Despertando el modelo del dispositivo…',
    downloadingModel: 'Descargando el modelo del dispositivo: {percent}%. Ocurre una sola vez.',
    answered: 'Respondido en tu dispositivo · a partir de {sections}',
    noModel: 'Este navegador no tiene un modelo integrado; estos son los fragmentos encontrados, palabra por palabra:',
    modelFailed: 'El modelo del dispositivo no pudo responder; estos son los fragmentos encontrados:',
    nothing: 'Nada coincide con eso. Prueba con otras palabras.',
    unavailable: 'No se pudo cargar el contenido.',
  },
  zh: {
    question: '你的问题',
    placeholder: '输入问题…',
    submit: '提问',
    searching: '正在查找…',
    loadingModel: '正在唤醒本地模型…',
    downloadingModel: '正在下载本地模型：{percent}%（仅需一次）。',
    answered: '已在本地设备回答 · 来源：{sections}',
    noModel: '当前浏览器没有内置模型，以下是匹配到的原文段落：',
    modelFailed: '本地模型未能回答，以下是匹配到的原文段落：',
    nothing: '没有找到匹配内容，请换个关键词试试。',
    unavailable: '无法加载内容。',
  },
  de: {
    question: 'Deine Frage',
    placeholder: 'Stell eine Frage…',
    submit: 'Fragen',
    searching: 'Suche läuft…',
    loadingModel: 'Lokales Modell wird gestartet…',
    downloadingModel: 'Lokales Modell wird geladen: {percent} %. Geschieht nur einmal.',
    answered: 'Lokal auf deinem Gerät beantwortet · aus {sections}',
    noModel: 'Dieser Browser hat kein integriertes Modell; hier sind die passenden Abschnitte im Wortlaut:',
    modelFailed: 'Das lokale Modell konnte nicht antworten; hier sind die passenden Abschnitte:',
    nothing: 'Keine Treffer. Versuche es mit anderen Begriffen.',
    unavailable: 'Der Inhalt konnte nicht geladen werden.',
  },
  ja: {
    question: '質問',
    placeholder: '質問を入力…',
    submit: '質問する',
    searching: '検索中…',
    loadingModel: 'オンデバイスモデルを起動中…',
    downloadingModel: 'オンデバイスモデルをダウンロード中: {percent}%（初回のみ）。',
    answered: 'デバイス上で回答しました · 出典: {sections}',
    noModel: 'このブラウザには内蔵モデルがないため、一致したセクションをそのまま表示します:',
    modelFailed: 'オンデバイスモデルが回答できなかったため、一致したセクションを表示します:',
    nothing: '一致する内容が見つかりませんでした。別の言葉でお試しください。',
    unavailable: 'コンテンツを読み込めませんでした。',
  },
  hi: {
    question: 'आपका प्रश्न',
    placeholder: 'एक प्रश्न पूछें…',
    submit: 'पूछें',
    searching: 'खोजा जा रहा है…',
    loadingModel: 'डिवाइस मॉडल शुरू हो रहा है…',
    downloadingModel: 'डिवाइस मॉडल डाउनलोड हो रहा है: {percent}%। यह केवल एक बार होता है।',
    answered: 'आपके डिवाइस पर उत्तर दिया गया · स्रोत: {sections}',
    noModel: 'इस ब्राउज़र में अंतर्निहित मॉडल नहीं है, इसलिए यहाँ मेल खाने वाले अंश हैं:',
    modelFailed: 'डिवाइस मॉडल उत्तर नहीं दे सका, इसलिए यहाँ मेल खाने वाले अंश हैं:',
    nothing: 'इससे कुछ मेल नहीं खाता। अन्य शब्द आज़माएँ।',
    unavailable: 'सामग्री लोड नहीं हो सकी।',
  },
  fr: {
    question: 'Votre question',
    placeholder: 'Posez une question…',
    submit: 'Demander',
    searching: 'Recherche…',
    loadingModel: 'Démarrage du modèle local…',
    downloadingModel: 'Téléchargement du modèle local : {percent} %. Une seule fois.',
    answered: 'Répondu sur votre appareil · depuis {sections}',
    noModel: 'Ce navigateur ne dispose pas de modèle intégré ; voici les sections correspondantes mot pour mot :',
    modelFailed: 'Le modèle local n’a pas pu répondre ; voici les sections correspondantes :',
    nothing: 'Aucun résultat. Essayez d’autres mots.',
    unavailable: 'Impossible de charger le contenu.',
  },
  ru: {
    question: 'Ваш вопрос',
    placeholder: 'Задайте вопрос…',
    submit: 'Спросить',
    searching: 'Поиск…',
    loadingModel: 'Запуск локальной модели…',
    downloadingModel: 'Загрузка локальной модели: {percent}%. Выполняется один раз.',
    answered: 'Ответ сформирован на вашем устройстве · источники: {sections}',
    noModel: 'В этом браузере нет встроенной модели; вот найденные разделы дословно:',
    modelFailed: 'Локальная модель не смогла ответить; вот найденные разделы:',
    nothing: 'Ничего не найдено. Попробуйте другие слова.',
    unavailable: 'Не удалось загрузить содержимое.',
  },
  it: {
    question: 'La tua domanda',
    placeholder: 'Fai una domanda…',
    submit: 'Chiedi',
    searching: 'Ricerca in corso…',
    loadingModel: 'Avvio del modello locale…',
    downloadingModel: 'Download del modello locale: {percent}%. Avviene una sola volta.',
    answered: 'Risposta generata sul dispositivo · da {sections}',
    noModel: 'Questo browser non ha un modello integrato; ecco le sezioni corrispondenti:',
    modelFailed: 'Il modello locale non è riuscito a rispondere; ecco le sezioni corrispondenti:',
    nothing: 'Nessuna corrispondenza. Prova con altre parole.',
    unavailable: 'Impossibile caricare il contenuto.',
  },
  ko: {
    question: '질문',
    placeholder: '질문을 입력하세요…',
    submit: '질문하기',
    searching: '검색 중…',
    loadingModel: '온디바이스 모델을 준비하는 중…',
    downloadingModel: '온디바이스 모델 다운로드 중: {percent}% (최초 1회).',
    answered: '기기에서 답변 생성 · 출처: {sections}',
    noModel: '이 브라우저에는 내장 모델이 없어 일치하는 원문 섹션을 표시합니다:',
    modelFailed: '온디바이스 모델이 응답하지 못해 일치하는 섹션을 표시합니다:',
    nothing: '일치하는 내용이 없습니다. 다른 단어로 시도해 보세요.',
    unavailable: '콘텐츠를 불러올 수 없습니다.',
  },
}

export function labelsFor(language: string | null | undefined, overrides: Partial<AskLabels> = {}): AskLabels {
  const base = LABELS[(language ?? 'en').toLowerCase().split('-')[0]!] ?? LABELS.en!
  return { ...base, ...overrides }
}
