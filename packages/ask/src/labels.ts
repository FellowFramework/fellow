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
}

export function labelsFor(language: string | null | undefined, overrides: Partial<AskLabels> = {}): AskLabels {
  const base = LABELS[(language ?? 'en').toLowerCase().split('-')[0]!] ?? LABELS.en!
  return { ...base, ...overrides }
}
