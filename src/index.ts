import { Context, Schema, Session } from 'koishi'

export const name = 'atis'

export interface Config {
  activeGroups?: string[]
}

export const Config: Schema<Config> = Schema.object({
  activeGroups: Schema.array(String()).description('允许使用 ATIS 指令的群组 ID 列表（为空则所有群均可使用）'),
})

const atisPronounce: Record<string, string> = {
  A: 'Alpha',
  B: 'Bravo',
  C: 'Charlie',
  D: 'Delta',
  E: 'Echo',
  F: 'Foxtrot',
  G: 'Golf',
  H: 'Hotel',
  I: 'India',
  J: 'Juliett',
  K: 'Kilo',
  L: 'Lima',
  M: 'Mike',
  N: 'November',
  O: 'Oscar',
  P: 'Papa',
  Q: 'Quebec',
  R: 'Romeo',
  S: 'Sierra',
  T: 'Tango',
  U: 'Uniform',
  V: 'Victor',
  W: 'Whiskey',
  X: 'X-Ray',
  Y: 'Yankee',
  Z: 'Zulu',
}

const cloudDatEn: Record<string, string> = {
  BKN: 'BROKEN',
  SCT: 'SCATTERED',
  OVC: 'OVERCAST',
  FEW: 'FEW CLOUDS',
  NSC: 'NO SIGNIFICANT CLOUDS',
  SKC: 'SKY CLEAR',
  CLR: 'CLEAR',
  CAVOK: 'CAVOK',
  VV: 'VERTICAL VISIBILITY',
}

const cloudDatZh: Record<string, string> = {
  BKN: '破碎云',
  SCT: '散云',
  OVC: '阴天',
  FEW: '少云',
  NSC: '无重要云层',
  SKC: '晴空',
  CLR: '晴朗',
  CAVOK: '能见度与云底良好',
  VV: '垂直能见度',
}

interface CloudLayer {
  cover: string
  base: number | null
}

interface ParsedMetar {
  windDir: number | 'VRB' | null
  windSpeed: number | null
  gust: number | null
  visibility: string | null
  clouds: CloudLayer[]
  temp: string | null
  dewp: string | null
  altim: string | null
  wxString: string
  rawOb: string
}

function getHttpErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  if (!('response' in error)) return undefined
  const response = (error as { response?: { status?: unknown } }).response
  return typeof response?.status === 'number' ? response.status : undefined
}

function getAtisCode(): { code: string; pronounce: string } {
  const now = new Date()
  const hour = now.getUTCHours()
  const minute = now.getUTCMinutes()
  const codeNum = (hour * 2 + Math.floor(minute / 30)) % 24
  const code = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[codeNum]
  return { code, pronounce: atisPronounce[code] }
}

async function getMetar(ctx: Context, icao: string): Promise<{ rawOb: string } | null> {
  try {
    const res = await ctx.http.get(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`)
    if (Array.isArray(res) && res.length > 0 && res[0].rawOb) {
      return res[0]
    }
  } catch (e) {
    ctx.logger('atis').warn('主 METAR API 失败:', e)
  }

  try {
    const res = await ctx.http.get(`https://api.etops.top/api/v1/weather/metar/${icao}`)
    if (res.code === 0 && res.data?.line) {
      return { rawOb: res.data.line.trim() }
    }
  } catch (e) {
    ctx.logger('atis').warn('备用 METAR API 失败:', e)
  }

  return null
}

async function getTaf(ctx: Context, icao: string): Promise<string | null> {
  // 优先使用中国国内机场专用源
  try {
    const res = await ctx.http.get(`http://xbzglw.com/xbinfo/app/common/airrpt/query?ccccs=${icao}&type=FT&hour=0`, { responseType: 'text' })
    if (res && typeof res === 'string' && res.includes('TAF')) {
      const lines = res.trim().split('\n')
      const tafLine = lines.find(l => l.startsWith('TAF'))
      if (tafLine) {
        // 删除机场代码前缀
        return tafLine.replace(/^TAF\s+\S+\s+/i, 'TAF ').trim()
      }
      return res.trim()
    }
  } catch (e) {
    ctx.logger('atis').warn('xbzglw TAF API 失败:', e)
  }

  // 次优先 etops.top
  try {
    const res = await ctx.http.get(`https://api.etops.top/api/v1/weather/taf/${icao}`)
    if (res.code === 0 && res.data?.line) {
      return res.data.line.trim()
    }
  } catch (e) {
    if (getHttpErrorStatus(e) !== 404) ctx.logger('atis').warn('etops TAF API 失败:', e)
  }

  // 备用 NOAA
  try {
    const text = await ctx.http.get(`https://aviationweather.gov/api/data/taf?ids=${icao}&format=raw`, { responseType: 'text' })
    if (text && text.includes(icao)) {
      const lines = text.replace(/\r/g, '\n').split('\n').filter(l => l.trim())
      if (lines.length > 0) return lines[0].trim()
    }
  } catch (e) {
    ctx.logger('atis').warn('NOAA TAF API 失败:', e)
  }

  return null
}

async function getAirportInfo(ctx: Context, icao: string): Promise<any[] | null> {
  try {
    const runwayRes = await ctx.http.get(`https://api.xflysim.com/pilot/api/realTimeMap/runway/${icao}`)
    const airportRes = await ctx.http.get(`https://api.xflysim.com/pilot/api/realTimeMap/airports/${icao}`)
    if (runwayRes.code === 20000 && airportRes.code === 20000) {
      return [airportRes.data, ...runwayRes.data]
    }
  } catch (e) {
    ctx.logger('atis').warn('机场信息 API 失败:', e)
  }
  return null
}

function calculateAvailableRunways(airportInfo: any[], windDir: number | 'VRB' | null): string[] {
  const rwyAll: Record<string, [number, number]> = {}
  for (const i of airportInfo.slice(1)) {
    if (!i.heIdent.includes('H') && i.closed === '0' && i.leHeadingDegt && i.heHeadingDegt) {
      rwyAll[`${i.leIdent}/${i.heIdent}`] = [parseInt(i.leHeadingDegt), parseInt(i.heHeadingDegt)]
    }
  }

  const rwyAval: string[] = []
  if (typeof windDir === 'number') {
    for (const [rwy, alignment] of Object.entries(rwyAll)) {
      const match = rwy.match(/([^/]+)\/([^/]+)/)
      if (!match) continue
      for (let idx = 0; idx < 2; idx++) {
        const angleDiff1 = (alignment[idx] - windDir + 360) % 360
        const angleDiff2 = (windDir - alignment[idx] + 360) % 360
        if (angleDiff1 <= 90 || angleDiff2 <= 90) {
          rwyAval.push(match[idx + 1])
        }
      }
    }
  } else {
    for (const rwy of Object.keys(rwyAll)) {
      const match = rwy.match(/([^/]+)\/([^/]+)/)
      if (match) rwyAval.push(match[1])
    }
  }
  return [...new Set(rwyAval)]
}

function simpleParseMetar(raw: string): ParsedMetar {
  const parts = raw.trim().split(/\s+/)
  let windDir: number | 'VRB' | null = null
  let windSpeed: number | null = null
  let gust: number | null = null
  let visibility: string | null = null
  let clouds: CloudLayer[] = []
  let temp: string | null = null
  let dewp: string | null = null
  let altim: string | null = null
  let wxString = ''

  let i = 1  // 从风开始

  for (; i < parts.length; i++) {
    const p = parts[i]

    // 风 (支持 KT 或 MPS)
    if (/^(VRB|\d{3})\d{2,3}(G\d{2,3})?(KT|MPS)/.test(p)) {
      const m = p.match(/^(\d{3}|VRB)(\d{2,3})(G(\d{2,3}))?(KT|MPS)/)
      if (m) {
        windDir = m[1] === 'VRB' ? 'VRB' : parseInt(m[1])
        windSpeed = parseInt(m[2])
        if (m[4]) gust = parseInt(m[4])
      }
      continue
    }

    // 能见度 (支持分数如 2SM, 1/2SM, 或纯数字米)
    if (/^\d*\/?\d*SM$/.test(p) || /^\d{4}$/.test(p) || p === 'CAVOK') {
      if (p === 'CAVOK') {
        visibility = '10000+'
        clouds = [{ cover: 'CAVOK', base: null }]
      } else if (p.endsWith('SM')) {
        // 处理如 2SM, 1/2SM
        const visSM = p.replace('SM', '')
        if (visSM.includes('/')) {
          const [num, den] = visSM.split('/')
          visibility = Math.round((parseInt(num) / parseInt(den)) * 1609.344) + ''
        } else {
          visibility = Math.round(parseFloat(visSM) * 1609.344) + ''
        }
      } else {
        // 米
        visibility = p
      }
      continue
    }

    // 云层
    if (/^(FEW|SCT|BKN|OVC|VV|NSC|SKC|CLR)\d{3}/.test(p)) {
      const m = p.match(/^([A-Z]{3,})(\d{3})/)
      if (m) {
        clouds.push({ cover: m[1], base: parseInt(m[2]) * 100 })
      }
      continue
    }

    // 温度/露点
    if (/^M?\d{2}\/M?\d{2}$/.test(p)) {
      const [t, d] = p.split('/')
      temp = t.replace('M', '-')
      dewp = d.replace('M', '-')
      continue
    }

    // QNH (支持 Qxxxx 或 Axxxx)
    if (/^[QA]\d{4}$/.test(p)) {
      if (p.startsWith('Q')) {
        altim = p.slice(1)
      } else if (p.startsWith('A')) {
        const inches = parseInt(p.slice(1)) / 100
        altim = Math.round(inches * 33.8639) + ''  // 英寸汞柱转 hPa
      }
      continue
    }

    // 天气现象
    if (/^[+-]?(RA|SN|DZ|FG|BR|TS|SH|GR|GS|PL|IC|UP|VC.+|MI|BC|DR|BL|PR|FZ)/.test(p)) {
      wxString += p + ' '
    }
  }

  return {
    windDir,
    windSpeed,
    gust,
    visibility,
    clouds,
    temp,
    dewp,
    altim,
    wxString: wxString.trim(),
    rawOb: raw,
  }
}

async function generateAtis(ctx: Context, icao: string): Promise<{ atisCombined: string; metarTaf: string } | null> {
  const [airportInfo, metarRaw, tafRaw] = await Promise.all([
    getAirportInfo(ctx, icao),
    getMetar(ctx, icao),
    getTaf(ctx, icao),
  ])

  if (!airportInfo || !metarRaw?.rawOb) {
    return null
  }

  const metar = simpleParseMetar(metarRaw.rawOb)

  const { pronounce } = getAtisCode()
  const now = new Date()
  const utcHour = now.getUTCHours().toString().padStart(2, '0')
  const utcMin = (Math.floor(now.getUTCMinutes() / 30) * 30).toString().padStart(2, '0')

  const rwyAval = calculateAvailableRunways(airportInfo, metar.windDir)

  const airportNameZh = airportInfo[0].cnName || airportInfo[0].name || airportInfo[0].enName || icao
  const airportNameEn = airportInfo[0].enName || icao

  const windDirTextEn = metar.windDir === 'VRB' ? 'VRB' : (metar.windDir ?? 0).toString().padStart(3, '0')
  const windDirTextZh = metar.windDir === 'VRB' ? '可变' : windDirTextEn

  const windSpeedText = metar.windSpeed !== null ? metar.windSpeed : '平静'  // 0 为平静
  const gustTextEn = metar.gust ? ` GUST ${metar.gust} MPS` : ''
  const gustTextZh = metar.gust ? ` 阵风 ${metar.gust} 米/秒` : ''

  const visibilityTextEn = metar.visibility ? (metar.visibility === '10000+' ? 'GREATER THAN 10000 METERS' : `${metar.visibility} METERS`) : 'UNKNOWN'
  const visibilityTextZh = metar.visibility ? (metar.visibility === '10000+' ? '大于10000米' : `${metar.visibility}米`) : '未知'

  let cloudsTextEn = ''
  let cloudsTextZh = ''
  if (metar.clouds.length > 0 && metar.clouds[0].cover === 'CAVOK') {
    cloudsTextEn = 'CAVOK. '
    cloudsTextZh = '能见度与云底良好。'
  } else if (metar.clouds.length > 0) {
    cloudsTextEn = metar.clouds.map(c => `${cloudDatEn[c.cover] || c.cover} AT ${c.base} FEET`).join(', ') + '. '
    cloudsTextZh = metar.clouds.map(c => `${cloudDatZh[c.cover] || c.cover} 云底 ${c.base} 英尺`).join('，') + '。'
  } else {
    cloudsTextEn = 'SKY CLEAR. '
    cloudsTextZh = '天空晴朗。'
  }

  const weatherText = metar.wxString ? `${metar.wxString}. ` : ''

  const atisZh = `**中文通播:**\n${airportNameZh} 信息 ${pronounce}，${utcHour}${utcMin} UTC。\n` +
    `起飞跑道 ${rwyAval.join('、')}，落地跑道 ${rwyAval.join('、')}，预计 ILS 进近。\n` +
    `风向 ${windDirTextZh}，风速 ${windSpeedText} 米/秒${gustTextZh}。\n` +
    `能见度 ${visibilityTextZh}。${weatherText}${cloudsTextZh}` +
    `温度 ${metar.temp ?? '未知'}°C，露点 ${metar.dewp ?? '未知'}°C。\n` +
    `QNH ${metar.altim ?? '未知'} hPa。\n` +
    `初次联系时报告已收到信息 ${pronounce}。`

  const atisEn = `\n**English ATIS:**\n${airportNameEn} INFORMATION ${pronounce}, ${utcHour}${utcMin} UTC. ` +
    `DEPARTURE RUNWAY ${rwyAval.join(', ')}, ARRIVAL RUNWAY ${rwyAval.join(', ')}, EXPECT ILS APPROACH. ` +
    `WIND ${windDirTextEn} AT ${windSpeedText} MPS${gustTextEn}. ` +
    `VISIBILITY ${visibilityTextEn}. ${weatherText}${cloudsTextEn}` +
    `TEMPERATURE ${metar.temp ?? 'UNKNOWN'}°C, DEW POINT ${metar.dewp ?? 'UNKNOWN'}°C. ` +
    `QNH ${metar.altim ?? 'UNKNOWN'} hPa. ` +
    `ADVISE ON INITIAL CONTACT YOU HAVE INFORMATION ${pronounce}.`

  const atisCombined = atisZh + atisEn

  const metarTaf = `**METAR（原始）：**\n${metar.rawOb}\n\n**TAF（原始）：**\n${tafRaw || '未能获取 TAF 数据（该机场可能无 TAF 或所有源不可用）'}`

  return { atisCombined, metarTaf }
}

export function apply(ctx: Context, config: Config) {
  ctx.logger('atis').info('ATIS 插件加载完成')

  ctx.command('atis <icao:string>', '获取机场 ATIS 信息（中英文合一 + METAR/TAF）')
    .alias('ATIS')
    .action(async ({ session }, icao) => {
      if (!icao || icao.length !== 4) {
        return '请输入有效的 4 位 ICAO 机场代码，例如：atis ZBAA'
      }
      icao = icao.toUpperCase()

      if (session?.guildId && config.activeGroups?.length && !config.activeGroups.includes(session.guildId)) {
        return '本群未启用 ATIS 功能。'
      }

      let airportNameZh = icao
      try {
        const airportRes = await ctx.http.get(`https://api.xflysim.com/pilot/api/realTimeMap/airports/${icao}`)
        if (airportRes.code === 20000) {
          airportNameZh = airportRes.data.cnName || airportRes.data.enName || icao
        }
      } catch (e) {
        ctx.logger('atis').warn('获取机场名称用于提示失败:', e)
      }

      await session?.send(`正在查询 ${icao}（${airportNameZh}）的 ATIS 通播，请稍等...`)

      const result = await generateAtis(ctx, icao)
      if (!result) {
        return '获取数据失败，请检查机场代码或稍后重试。'
      }

      await session?.send(result.atisCombined)
      await session?.send(result.metarTaf)
    })
}
