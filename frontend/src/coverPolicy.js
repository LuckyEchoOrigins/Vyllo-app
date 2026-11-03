// Capas de terceiros (TheTVDB, TVmaze, TMDB, Wikipedia, lojas, Open Library):
// o que se mostra no site e o que entra nas imagens exportadas. O mesmo que
// a app Flutter (lib/config/features.dart).
//
//  - VITE_SHOW_COVERS=false: nenhuma capa no site (nem as guardadas de fontes
//    antigas, nem as fotos escolhidas pelo utilizador); fica o cartaz da
//    Vyllo. Por omissao as capas mostram-se, como sempre.
//  - VITE_EXPORT_COVERS=true: as capas voltam a entrar nas imagens
//    exportadas (partilhas, Wrapped). Por omissao nao entram: nao ha
//    autorizacao para esse uso, e uma foto escolhida pelo utilizador pode ser
//    a de um cartaz.
//
// Os URLs guardados nunca mudam: volta-se atras com outra build.

export const showCovers = import.meta.env.VITE_SHOW_COVERS !== 'false'

// O Cloudinary (image/fetch) vai buscar cada capa e guarda uma copia reduzida
// na conta da Vyllo. VITE_COVER_CDN=false mostra as capas diretamente da
// fonte (hotlink), sem essa copia; por omissao fica como esta.
export const coverCdn = import.meta.env.VITE_COVER_CDN !== 'false'
export const exportCovers = showCovers && import.meta.env.VITE_EXPORT_COVERS === 'true'

/** A capa a mostrar no site, ou null (cartaz da Vyllo). */
export const displayCover = (src) => (showCovers ? src || null : null)

/** A capa para uma imagem exportada, ou null (cartaz da Vyllo). */
export const exportCover = (src) => (exportCovers ? src || null : null)
