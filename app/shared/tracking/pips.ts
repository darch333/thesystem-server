// The desk's pip maths — one implementation, in the high-water module. Every
// reader imports these names from here; none of them keeps its own copy.

export {
  signalPipSize,
  pipsFromEntry,
  signalResultPips,
  isWinOf,
  peakTpOf,
  peakPipsOf,
} from './highWater.ts';