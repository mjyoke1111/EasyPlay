import { useState, type ReactNode } from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

const mkSvg =
  (viewBox: string, fillRule?: 'nonzero' | 'evenodd') =>
  (d: string) =>
  ({ size = 24, className }: IconProps): ReactNode => (
    <svg width={size} height={size} viewBox={viewBox} fill="currentColor" fillRule={fillRule} className={className} aria-hidden>
      <path d={d} />
    </svg>
  );

const i24 = mkSvg('0 0 24 24');
const i24e = mkSvg('0 0 24 24', 'evenodd');
const i960 = mkSvg('0 -960 960 960');

export const IconHome = i24('M10,20v-6h4v6h5v-8h3L12,3 2,12h3v8z');
export const IconMovies = i24('M18,4l2,4h-3l-2,-4h-2l2,4h-3l-2,-4H8l2,4H7L5,4H4c-1.1,0 -1.99,0.9 -1.99,2L2,18c0,1.1 0.9,2 2,2h16c1.1,0 2,-0.9 2,-2V4h-4z');
export const IconTV = i24('M21,3H3c-1.1,0 -2,0.9 -2,2v12c0,1.1 0.9,2 2,2h5v2h8v-2h5c1.1,0 1.99,-0.9 1.99,-2L23,5c0,-1.1 -0.9,-2 -2,-2zM21,17H3V5h18v12z');
export const IconKids = i24('M12,2C6.48,2 2,6.48 2,12s4.48,10 10,10 10,-4.48 10,-10S17.52,2 12,2zM12,6c1.66,0 3,1.34 3,3s-1.34,3 -3,3 -3,-1.34 -3,-3 1.34,-3 3,-3zM12,18c-2.33,0 -4.32,-1.45 -5.12,-3.5 1.12,-1.19 3.09,-1.5 5.12,-1.5s4,0.31 5.12,1.5C16.32,16.55 14.33,18 12,18z');
export const IconTrophy = i24('M19,5h-2V3H7v2H5c-1.1,0 -2,0.9 -2,2v1c0,2.55 1.92,4.63 4.39,4.94 0.63,1.5 1.98,2.63 3.61,2.96V19H7v2h10v-2h-4v-3.1c1.63,-0.33 2.98,-1.46 3.61,-2.96C19.08,12.63 21,10.55 21,8V7c0,-1.1 -0.9,-2 -2,-2zM5,8V7h2v3.82C5.84,10.4 5,9.3 5,8zM19,8c0,1.3 -0.84,2.4 -2,2.82V7h2v1z');
export const IconSparkles = i24('M19,9l1.25,-2.75L23,5l-2.75,-1.25L19,1l-1.25,2.75L15,5l2.75,1.25L19,9zM11.5,9.5L9,4L6.5,9.5L1,12l5.5,2.5L9,20l2.5,-5.5L17,12L11.5,9.5zM19,15l-1.25,2.75L15,19l2.75,1.25L19,23l1.25,-2.75L23,19l-2.75,-1.25L19,15z');
export const IconIptv = i24('M7.76,16.24C6.67,15.16 6,13.66 6,12s0.67,-3.16 1.76,-4.24l1.42,1.42C8.45,9.9 8,10.9 8,12c0,1.1 0.45,2.1 1.17,2.83L7.76,16.24zM16.24,16.24l-1.42,-1.42C15.55,14.1 16,13.1 16,12c0,-1.1 -0.45,-2.1 -1.17,-2.83l1.42,-1.42C17.33,8.84 18,10.34 18,12S17.33,15.16 16.24,16.24zM12,10c-1.1,0 -2,0.9 -2,2s0.9,2 2,2s2,-0.9 2,-2S13.1,10 12,10zM20,12c0,2.21 -0.9,4.21 -2.35,5.65l1.42,1.42C20.88,17.26 22,14.76 22,12s-1.12,-5.26 -2.93,-7.07l-1.42,1.42C19.1,7.79 20,9.79 20,12zM6.35,6.35L4.93,4.93C3.12,6.74 2,9.24 2,12s1.12,5.26 2.93,7.07l1.42,-1.42C4.9,16.21 4,14.21 4,12S4.9,7.79 6.35,6.35z');
export const IconSearch = i24('M15.5,14h-0.79l-0.28,-0.27C15.41,12.59 16,11.11 16,9.5 16,5.91 13.09,3 9.5,3S3,5.91 3,9.5 5.91,16 9.5,16c1.61,0 3.09,-0.59 4.23,-1.57l0.27,0.28v0.79l5,4.99L20.49,19l-4.99,-5zM9.5,14C7.01,14 5,11.99 5,9.5S7.01,5 9.5,5 14,7.01 14,9.5 11.99,14 9.5,14z');
export const IconGear = i24('M19.14,12.94c0.04,-0.3 0.06,-0.61 0.06,-0.94c0,-0.32 -0.02,-0.64 -0.07,-0.94l2.03,-1.58c0.18,-0.14 0.23,-0.41 0.12,-0.61l-1.92,-3.32c-0.12,-0.22 -0.37,-0.29 -0.59,-0.22l-2.39,0.96c-0.5,-0.38 -1.03,-0.7 -1.62,-0.94L14.4,2.81c-0.04,-0.24 -0.24,-0.41 -0.48,-0.41h-3.84c-0.24,0 -0.43,0.17 -0.47,0.41L9.25,5.35C8.66,5.59 8.12,5.92 7.63,6.29L5.24,5.33c-0.22,-0.08 -0.47,0 -0.59,0.22L2.74,8.87C2.62,9.08 2.66,9.34 2.86,9.48l2.03,1.58C4.84,11.36 4.8,11.69 4.8,12s0.02,0.64 0.07,0.94l-2.03,1.58c-0.18,0.14 -0.23,0.41 -0.12,0.61l1.92,3.32c0.12,0.22 0.37,0.29 0.59,0.22l2.39,-0.96c0.5,0.38 1.03,0.7 1.62,0.94l0.36,2.54c0.05,0.24 0.24,0.41 0.48,0.41h3.84c0.24,0 0.44,-0.17 0.47,-0.41l0.36,-2.54c0.59,-0.24 1.13,-0.56 1.62,-0.94l2.39,0.96c0.22,0.08 0.47,0 0.59,-0.22l1.92,-3.32c0.12,-0.22 0.07,-0.47 -0.12,-0.61L19.14,12.94zM12,15.6c-1.98,0 -3.6,-1.62 -3.6,-3.6s1.62,-3.6 3.6,-3.6s3.6,1.62 3.6,3.6S13.98,15.6 12,15.6z');
export const IconShield = i24('M12,1L3,5v6c0,5.55 3.84,10.74 9,12 5.16,-1.26 9,-6.45 9,-12V5l-9,-4zM12,3.18l7,3.12V11c0,4.52 -2.98,8.69 -7,9.93 -4.02,-1.24 -7,-5.41 -7,-9.93V6.3l7,-3.12z');
export const IconShieldCheck = i24('M12,1L3,5v6c0,5.55 3.84,10.74 9,12 5.16,-1.26 9,-6.45 9,-12V5l-9,-4zM10,17l-4,-4 1.41,-1.41L10,14.17l6.59,-6.59L18,9l-8,8z');
export const IconDownload = i24('M5,20h14v-2H5V20zM19,9h-4V3H9v6H5l7,7L19,9z');
export const IconFolder = i24('M10,4H4c-1.1,0 -1.99,0.9 -1.99,2L2,18c0,1.1 0.9,2 2,2h16c1.1,0 2,-0.9 2,-2V8c0,-1.1 -0.9,-2 -2,-2h-8l-2,-2z');
export const IconGlobe = i24('M11.99,2C6.47,2 2,6.48 2,12s4.47,10 9.99,10C17.52,22 22,17.52 22,12S17.52,2 11.99,2zM18.92,8h-2.95c-0.32,-1.25 -0.78,-2.45 -1.38,-3.56 1.84,0.63 3.37,1.91 4.33,3.56zM12,4.04c0.83,1.2 1.48,2.53 1.91,3.96h-3.82c0.43,-1.43 1.08,-2.76 1.91,-3.96zM4.26,14C4.1,13.36 4,12.69 4,12s0.1,-1.36 0.26,-2h3.38c-0.08,0.66 -0.14,1.32 -0.14,2 0,0.68 0.06,1.34 0.14,2H4.26zM5.08,16h2.95c0.32,1.25 0.78,2.45 1.38,3.56 -1.84,-0.63 -3.37,-1.9 -4.33,-3.56zM8.03,8H5.08c0.96,-1.66 2.49,-2.93 4.33,-3.56C8.81,5.55 8.35,6.75 8.03,8zM12,19.96c-0.83,-1.2 -1.48,-2.53 -1.91,-3.96h3.82c-0.43,1.43 -1.08,2.76 -1.91,3.96zM14.34,14H9.66c-0.09,-0.66 -0.16,-1.32 -0.16,-2 0,-0.68 0.07,-1.35 0.16,-2h4.68c0.09,0.65 0.16,1.32 0.16,2 0,0.68 -0.07,1.34 -0.16,2zM14.59,19.56c0.6,-1.11 1.06,-2.31 1.38,-3.56h2.95c-0.96,1.65 -2.49,2.93 -4.33,3.56zM16.36,14c0.08,-0.66 0.14,-1.32 0.14,-2 0,-0.68 -0.06,-1.34 -0.14,-2h3.38c0.16,0.64 0.26,1.31 0.26,2s-0.1,1.36 -0.26,2h-3.38z');
export const IconHeart = i24('M12,21.35l-1.45,-1.32C5.4,15.36 2,12.28 2,8.5 2,5.42 4.42,3 7.5,3c1.74,0 3.41,0.81 4.5,2.09C13.09,3.81 14.76,3 16.5,3 19.58,3 22,5.42 22,8.5c0,3.78 -3.4,6.86 -8.55,11.54L12,21.35z');
export const IconTrash = i24('M6,19c0,1.1 0.9,2 2,2h8c1.1,0 2,-0.9 2,-2V7H6v12zM19,4h-3.5l-1,-1h-5l-1,1H5v2h14V4z');
export const IconRefresh = i24('M17.65,6.35C16.2,4.9 14.21,4 12,4c-4.42,0 -7.99,3.58 -7.99,8s3.57,8 7.99,8c3.73,0 6.84,-2.55 7.73,-6h-2.08c-0.82,2.33 -3.04,4 -5.65,4 -3.31,0 -6,-2.69 -6,-6s2.69,-6 6,-6c1.66,0 3.14,0.69 4.22,1.78L13,11h7V4l-2.35,2.35z');
export const IconInfo = i24('M12,2C6.48,2 2,6.48 2,12s4.48,10 10,10 10,-4.48 10,-10S17.52,2 12,2zM13,17h-2v-6h2v6zM13,9h-2L11,7h2v2z');
export const IconAdd = i24('M19,13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z');
export const IconPeople = i24('M16,11c1.66,0 2.99,-1.34 2.99,-3S17.66,5 16,5c-1.66,0 -3,1.34 -3,3s1.34,3 3,3zM8,11c1.66,0 2.99,-1.34 2.99,-3S9.66,5 8,5C6.34,5 5,6.34 5,8s1.34,3 3,3zM8,13c-2.33,0 -7,1.17 -7,3.5V19h14v-2.5c0,-2.33 -4.67,-3.5 -7,-3.5zM16,13c-0.29,0 -0.62,0.02 -0.97,0.05 1.16,0.84 1.97,1.97 1.97,3.45V19h6v-2.5c0,-2.33 -4.67,-3.5 -7,-3.5z');
export const IconHouseUser = IconPeople;
export const IconMic = i24('M12,14c1.66,0 2.99,-1.34 2.99,-3L15,5c0,-1.66 -1.34,-3 -3,-3S9,3.34 9,5v6c0,1.66 1.34,3 3,3zM17.3,11c0,3 -2.54,5.1 -5.3,5.1S6.7,14 6.7,11L5,11c0,3.41 2.72,6.23 6,6.72L11,21h2v-3.28c3.28,-0.48 6,-3.3 6,-6.72h-1.7z');
export const IconPlayerHome = i24('M12,3.6 L3.4,11.2 H5.8 V19.6 H10 V14.2 H14 V19.6 H18.2 V11.2 H20.6 Z');
export const IconSubs = i24e('M4,4 H20 A2,2 0 0 1 22,6 V18 A2,2 0 0 1 20,20 H4 A2,2 0 0 1 2,18 V6 A2,2 0 0 1 4,4 Z M10.66,9.74 A3.2,3.2 0 1 0 10.66,14.26 L9.74,13.34 A1.9,1.9 0 1 1 9.74,10.66 Z M17.86,9.74 A3.2,3.2 0 1 0 17.86,14.26 L16.94,13.34 A1.9,1.9 0 1 1 16.94,10.66 Z');
export const IconPalette = i24('M12,3c-4.97,0 -9,4.03 -9,9 0,4.97 4.04,9 9,9 0.83,0 1.5,-0.67 1.5,-1.5 0,-0.39 -0.15,-0.74 -0.39,-1.01 -0.23,-0.26 -0.38,-0.61 -0.38,-0.99 0,-0.83 0.67,-1.5 1.5,-1.5H16c2.76,0 5,-2.24 5,-5 0,-4.42 -4.03,-8 -9,-8zM6.5,12c-0.83,0 -1.5,-0.67 -1.5,-1.5S5.67,9 6.5,9 8,9.67 8,10.5 7.33,12 6.5,12zM9.5,8C8.67,8 8,7.33 8,6.5S8.67,5 9.5,5 11,5.67 11,6.5 10.33,8 9.5,8zM14.5,8C13.67,8 13,7.33 13,6.5S13.67,5 14.5,5 16,5.67 16,6.5 15.33,8 14.5,8zM17.5,12c-0.83,0 -1.5,-0.67 -1.5,-1.5S16.67,9 17.5,9s1.5,0.67 1.5,1.5 -0.67,1.5 -1.5,1.5z');
export const IconChevronLeft = i24('M15.41,7.41L14,6l-6,6 6,6 1.41,-1.41L10.83,12z');
export const IconChevronRight = i24('M10,6L8.59,7.41 13.17,12l-4.58,4.59L10,18l6,-6z');
export const IconShare = i24('M18,16.08c-0.76,0 -1.44,0.3 -1.96,0.77L8.91,12.7c0.05,-0.23 0.09,-0.46 0.09,-0.7s-0.04,-0.47 -0.09,-0.7l7.05,-4.11c0.54,0.5 1.25,0.81 2.04,0.81 1.66,0 3,-1.34 3,-3s-1.34,-3 -3,-3 -3,1.34 -3,3c0,0.24 0.04,0.47 0.09,0.7L8.04,9.81C7.5,9.31 6.79,9 6,9c-1.66,0 -3,1.34 -3,3s1.34,3 3,3c0.79,0 1.5,-0.31 2.04,-0.81l7.12,4.16c-0.05,0.21 -0.08,0.43 -0.08,0.65 0,1.61 1.31,2.92 2.92,2.92 1.61,0 2.92,-1.31 2.92,-2.92s-1.31,-2.92 -2.92,-2.92z');
export const IconArrowUp = i24('M4,12l1.41,1.41L11,7.83V20h2V7.83l5.58,5.59L20,12l-8,-8 -8,8z');

export const IconBack = i960('m313-440 196 196q12 12 11.5 28T508-188q-12 11-28 11.5T452-188L188-452q-6-6-8.5-13t-2.5-15q0-8 2.5-15t8.5-13l264-264q11-11 27.5-11t28.5 11q12 12 12 28.5T508-715L313-520h447q17 0 28.5 11.5T800-480q0 17-11.5 28.5T760-440H313Z');
export const IconPlay = i960('M320-273v-414q0-17 12-28.5t28-11.5q5 0 10.5 1.5T381-721l326 207q9 6 13.5 15t4.5 19q0 10-4.5 19T707-446L381-239q-5 3-10.5 4.5T360-233q-16 0-28-11.5T320-273Z');
export const IconPause = i960('M640-200q-33 0-56.5-23.5T560-280v-400q0-33 23.5-56.5T640-760q33 0 56.5 23.5T720-680v400q0 33-23.5 56.5T640-200Zm-320 0q-33 0-56.5-23.5T240-280v-400q0-33 23.5-56.5T320-760q33 0 56.5 23.5T400-680v400q0 33-23.5 56.5T320-200Z');
export const IconRw10 = i960('M360-500h-30q-13 0-21.5-8.5T300-530q0-13 8.5-21.5T330-560h60q13 0 21.5 8.5T420-530v180q0 13-8.5 21.5T390-320q-13 0-21.5-8.5T360-350v-150Zm140 180q-17 0-28.5-11.5T460-360v-160q0-17 11.5-28.5T500-560h80q17 0 28.5 11.5T620-520v160q0 17-11.5 28.5T580-320h-80Zm20-60h40v-120h-40v120ZM339.5-108.5q-65.5-28.5-114-77t-77-114Q120-365 120-440q0-17 11.5-28.5T160-480q17 0 28.5 11.5T200-440q0 117 81.5 198.5T480-160q117 0 198.5-81.5T760-440q0-117-81.5-198.5T480-720h-6l34 34q12 12 11.5 28T508-630q-12 12-28.5 12.5T451-629L348-732q-12-12-12-28t12-28l103-103q12-12 28.5-11.5T508-890q11 12 11.5 28T508-834l-34 34h6q75 0 140.5 28.5t114 77q48.5 48.5 77 114T840-440q0 75-28.5 140.5t-77 114q-48.5 48.5-114 77T480-80q-75 0-140.5-28.5Z');
export const IconFf10 = i960('M339.5-108.5q-65.5-28.5-114-77t-77-114Q120-365 120-440t28.5-140.5q28.5-65.5 77-114t114-77Q405-800 480-800h6l-34-34q-12-12-11.5-28t11.5-28q12-12 28.5-12.5T509-891l103 103q12 12 12 28t-12 28L509-629q-12 12-28.5 11.5T452-630q-11-12-11.5-28t11.5-28l34-34h-6q-117 0-198.5 81.5T200-440q0 117 81.5 198.5T480-160q117 0 198.5-81.5T760-440q0-17 11.5-28.5T800-480q17 0 28.5 11.5T840-440q0 75-28.5 140.5t-77 114q-48.5 48.5-114 77T480-80q-75 0-140.5-28.5ZM360-500h-30q-13 0-21.5-8.5T300-530q0-13 8.5-21.5T330-560h60q13 0 21.5 8.5T420-530v180q0 13-8.5 21.5T390-320q-13 0-21.5-8.5T360-350v-150Zm140 180q-17 0-28.5-11.5T460-360v-160q0-17 11.5-28.5T500-560h80q17 0 28.5 11.5T620-520v160q0 17-11.5 28.5T580-320h-80Zm20-60h40v-120h-40v120Z');
export const IconQuality = i960('M300-440h80v50q0 13 8.5 21.5T410-360q13 0 21.5-8.5T440-390v-180q0-13-8.5-21.5T410-600q-13 0-21.5 8.5T380-570v70h-80v-70q0-13-8.5-21.5T270-600q-13 0-21.5 8.5T240-570v180q0 13 8.5 21.5T270-360q13 0 21.5-8.5T300-390v-50Zm240 80h140q17 0 28.5-11.5T720-400v-160q0-17-11.5-28.5T680-600H540q-8 0-14 6t-6 14v200q0 8 6 14t14 6Zm40-60v-120h80v120h-80ZM160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h640q33 0 56.5 23.5T880-720v480q0 33-23.5 56.5T800-160H160Z');
export const IconSpeed = i960('M418-340q25 25 63 23.5t55-27.5l169-253q9-14-2.5-25.5T677-625L424-456q-26 18-28.5 54.5T418-340ZM204-160q-22 0-40.5-9.5T134-198q-26-47-40-97.5T80-400q0-83 31.5-156T197-683q54-54 127-85.5T480-800q82 0 154 31t126 84.5q54 53.5 86 125T879-406q1 55-12.5 107.5T825-198q-11 19-29.5 28.5T755-160H204Z');
export const IconServers = i960('M300-720q-25 0-42.5 17.5T240-660q0 25 17.5 42.5T300-600q25 0 42.5-17.5T360-660q0-25-17.5-42.5T300-720Zm0 400q-25 0-42.5 17.5T240-260q0 25 17.5 42.5T300-200q25 0 42.5-17.5T360-260q0-25-17.5-42.5T300-320ZM160-840h640q17 0 28.5 11.5T840-800v280q0 17-11.5 28.5T800-480H160q-17 0-28.5-11.5T120-520v-280q0-17 11.5-28.5T160-840Zm0 400h640q17 0 28.5 11.5T840-400v280q0 17-11.5 28.5T800-80H160q-17 0-28.5-11.5T120-120v-280q0-17 11.5-28.5T160-440Z');
export const IconEpisodes = i960('M701-535q14-9 14-25t-14-25L506-710q-15-10-30.5-1.5T460-685v250q0 18 15.5 26.5T506-410l195-125ZM320-240q-33 0-56.5-23.5T240-320v-480q0-33 23.5-56.5T320-880h480q33 0 56.5 23.5T880-800v480q0 33-23.5 56.5T800-240H320ZM160-80q-33 0-56.5-23.5T80-160v-520q0-17 11.5-28.5T120-720q17 0 28.5 11.5T160-680v520h520q17 0 28.5 11.5T720-120q0 17-11.5 28.5T680-80H160Z');
export const IconPrev = i960('M220-280v-400q0-17 11.5-28.5T260-720q17 0 28.5 11.5T300-680v400q0 17-11.5 28.5T260-240q-17 0-28.5-11.5T220-280Zm458-1L430-447q-9-6-13.5-14.5T412-480q0-10 4.5-18.5T430-513l248-166q5-4 11-5t11-1q16 0 28 11t12 29v330q0 18-12 29t-28 11q-5 0-11-1t-11-5Z');
export const IconNext = i960('M660-280v-400q0-17 11.5-28.5T700-720q17 0 28.5 11.5T740-680v400q0 17-11.5 28.5T700-240q-17 0-28.5-11.5T660-280Zm-440-35v-330q0-18 12-29t28-11q5 0 11 1t11 5l248 166q9 6 13.5 14.5T548-480q0 10-4.5 18.5T530-447L282-281q-5 4-11 5t-11 1q-16 0-28-11t-12-29Z');
export const IconSliders = i960('M451.5-131.5Q440-143 440-160v-160q0-17 11.5-28.5T480-360q17 0 28.5 11.5T520-320v40h280q17 0 28.5 11.5T840-240q0 17-11.5 28.5T800-200H520v40q0 17-11.5 28.5T480-120q-17 0-28.5-11.5ZM160-200q-17 0-28.5-11.5T120-240q0-17 11.5-28.5T160-280h160q17 0 28.5 11.5T360-240q0 17-11.5 28.5T320-200H160Zm131.5-171.5Q280-383 280-400v-40H160q-17 0-28.5-11.5T120-480q0-17 11.5-28.5T160-520h120v-40q0-17 11.5-28.5T320-600q17 0 28.5 11.5T360-560v160q0 17-11.5 28.5T320-360q-17 0-28.5-11.5ZM480-440q-17 0-28.5-11.5T440-480q0-17 11.5-28.5T480-520h320q17 0 28.5 11.5T840-480q0 17-11.5 28.5T800-440H480Zm131.5-171.5Q600-623 600-640v-160q0-17 11.5-28.5T640-840q17 0 28.5 11.5T680-800v40h120q17 0 28.5 11.5T840-720q0 17-11.5 28.5T800-680H680v40q0 17-11.5 28.5T640-600q-17 0-28.5-11.5ZM160-680q-17 0-28.5-11.5T120-720q0-17 11.5-28.5T160-760h320q17 0 28.5 11.5T520-720q0 17-11.5 28.5T480-680H160Z');
export const IconFullscreen = i960('M200-200h80q17 0 28.5 11.5T320-160q0 17-11.5 28.5T280-120H160q-17 0-28.5-11.5T120-160v-120q0-17 11.5-28.5T160-320q17 0 28.5 11.5T200-280v80Zm560 0v-80q0-17 11.5-28.5T800-320q17 0 28.5 11.5T840-280v120q0 17-11.5 28.5T800-120H680q-17 0-28.5-11.5T640-160q0-17 11.5-28.5T680-200h80ZM200-760v80q0 17-11.5 28.5T160-640q-17 0-28.5-11.5T120-680v-120q0-17 11.5-28.5T160-840h120q17 0 28.5 11.5T320-800q0 17-11.5 28.5T280-760h-80Zm560 0h-80q-17 0-28.5-11.5T640-800q0-17 11.5-28.5T680-840h120q17 0 28.5 11.5T840-800v120q0 17-11.5 28.5T800-640q-17 0-28.5-11.5T760-680v-80Z');
export const IconFullscreenExit = i960('M240-240h-80q-17 0-28.5-11.5T120-280q0-17 11.5-28.5T160-320h120q17 0 28.5 11.5T320-280v120q0 17-11.5 28.5T280-120q-17 0-28.5-11.5T240-160v-80Zm480 0v80q0 17-11.5 28.5T680-120q-17 0-28.5-11.5T640-160v-120q0-17 11.5-28.5T680-320h120q17 0 28.5 11.5T840-280q0 17-11.5 28.5T800-240h-80ZM240-720v-80q0-17 11.5-28.5T280-840q17 0 28.5 11.5T320-800v120q0 17-11.5 28.5T280-640H160q-17 0-28.5-11.5T120-680q0-17 11.5-28.5T160-720h80Zm480 0h80q17 0 28.5 11.5T840-680q0 17-11.5 28.5T800-640H680q-17 0-28.5-11.5T640-680v-120q0-17 11.5-28.5T680-840q17 0 28.5 11.5T720-800v80Z');
export const IconCast = i960('M880-240q0 33-23.5 56.5T800-160H633q-14 0-23.5-10.5T599-195q-6-95-43.5-177.5t-98-146.5q-60.5-64-141-105T143-676q-26-3-44.5-20.5T80-740q0-26 18.5-43t44.5-17h657q33 0 56.5 23.5T880-720v480Zm-560 80q-16 0-28-9.5T277-195q-11-63-56.5-107T112-357q-15-2-23.5-14.5T80-400q0-17 11-28.5t26-9.5q94 12 160.5 79T357-198q2 16-9 27t-28 11Zm160 0q-17 0-28.5-11T438-199q-14-128-104.5-217T115-518q-16-2-25.5-14T80-560q0-17 10.5-29t25.5-10q161 13 274 125t128 273q2 17-9.5 29T480-160Zm-350 0q-21 0-35.5-14.5T80-210q0-21 14.5-35.5T130-260q21 0 35.5 14.5T180-210q0 21-14.5 35.5T130-160Z');
export const IconVolume = i960('M760-481q0-83-44-151.5T598-735q-15-7-22-21.5t-2-29.5q6-16 21.5-23t31.5 0q97 43 155 131.5T840-481q0 108-58 196.5T627-153q-16 7-31.5 0T574-176q-5-15 2-29.5t22-21.5q74-34 118-102.5T760-481ZM280-360H160q-17 0-28.5-11.5T120-400v-160q0-17 11.5-28.5T160-600h120l132-132q19-19 43.5-8.5T480-703v446q0 27-24.5 37.5T412-228L280-360Zm380-120q0 42-19 79.5T591-339q-10 6-20.5.5T560-356v-250q0-12 10.5-17.5t20.5.5q31 25 50 63t19 80Z');
export const IconVoice = i960('M920-600q0 69-24.5 131.5T829-355q-12 14-30 15t-32-13q-13-13-12-31t12-33q30-38 46.5-85t16.5-98q0-51-16.5-97T767-781q-12-15-12.5-33t12.5-32q13-14 31.5-13.5T829-845q42 51 66.5 113.5T920-600Zm-182 0q0 32-10 61.5T700-484q-11 15-29.5 15.5T638-482q-13-13-13.5-31.5T633-549q6-11 9.5-24t3.5-27q0-14-3.5-27t-9.5-25q-9-17-8.5-35t13.5-31q14-14 32.5-13.5T700-716q18 25 28 54.5t10 61.5ZM360-440q-66 0-113-47t-47-113q0-66 47-113t113-47q66 0 113 47t47 113q0 66-47 113t-113 47ZM40-200v-32q0-33 17-62t47-44q51-26 115-44t141-18q77 0 141 18t115 44q30 15 47 44t17 62v32q0 33-23.5 56.5T600-120H120q-33 0-56.5-23.5T40-200Z');
export const IconSun = i960('M338.5-338.5Q280-397 280-480t58.5-141.5Q397-680 480-680t141.5 58.5Q680-563 680-480t-58.5 141.5Q563-280 480-280t-141.5-58.5ZM80-440q-17 0-28.5-11.5T40-480q0-17 11.5-28.5T80-520h80q17 0 28.5 11.5T200-480q0 17-11.5 28.5T160-440H80Zm720 0q-17 0-28.5-11.5T760-480q0-17 11.5-28.5T800-520h80q17 0 28.5 11.5T920-480q0 17-11.5 28.5T880-440h-80ZM451.5-771.5Q440-783 440-800v-80q0-17 11.5-28.5T480-920q17 0 28.5 11.5T520-880v80q0 17-11.5 28.5T480-760q-17 0-28.5-11.5Zm0 720Q440-63 440-80v-80q0-17 11.5-28.5T480-200q17 0 28.5 11.5T520-160v80q0 17-11.5 28.5T480-40q-17 0-28.5-11.5ZM226-678l-43-42q-12-11-11.5-28t11.5-29q12-12 29-12t28 12l42 43q11 12 11 28t-11 28q-11 12-27.5 11.5T226-678Zm494 495-42-43q-11-12-11-28.5t11-27.5q11-12 27.5-11.5T734-282l43 42q12 11 11.5 28T777-183q-12 12-29 12t-28-12Zm-42-495q-12-11-11.5-27.5T678-734l42-43q11-12 28-11.5t29 11.5q12 12 12 29t-12 28l-43 42q-12 11-28 11t-28-11ZM183-183q-12-12-12-29t12-28l43-42q12-11 28.5-11t27.5 11q12 11 11.5 27.5T282-226l-42 43q-11 12-28 11.5T183-183Z');
export const IconZoom = i960('M800-640v-80h-80q-17 0-28.5-11.5T680-760q0-17 11.5-28.5T720-800h80q33 0 56.5 23.5T880-720v80q0 17-11.5 28.5T840-600q-17 0-28.5-11.5T800-640Zm-720 0v-80q0-33 23.5-56.5T160-800h80q17 0 28.5 11.5T280-760q0 17-11.5 28.5T240-720h-80v80q0 17-11.5 28.5T120-600q-17 0-28.5-11.5T80-640Zm720 480h-80q-17 0-28.5-11.5T680-200q0-17 11.5-28.5T720-240h80v-80q0-17 11.5-28.5T840-360q17 0 28.5 11.5T880-320v80q0 33-23.5 56.5T800-160Zm-640 0q-33 0-56.5-23.5T80-240v-80q0-17 11.5-28.5T120-360q17 0 28.5 11.5T160-320v80h80q17 0 28.5 11.5T280-200q0 17-11.5 28.5T240-160h-80Zm80-240v-160q0-33 23.5-56.5T320-640h320q33 0 56.5 23.5T720-560v160q0 33-23.5 56.5T640-320H320q-33 0-56.5-23.5T240-400Z');
export const IconRestart = i960('M393-132q-103-29-168-113.5T160-440q0-57 19-108.5t54-94.5q11-12 27-12.5t29 12.5q11 11 11.5 27T290-586q-24 31-37 68t-13 78q0 81 47.5 144.5T410-209q13 4 21.5 15t8.5 24q0 20-14 31.5t-33 6.5Zm174 0q-19 5-33-7t-14-32q0-12 8.5-23t21.5-15q75-24 122.5-87T720-440q0-100-70-170t-170-70h-3l16 16q11 11 11 28t-11 28q-11 11-28 11t-28-11l-84-84q-6-6-8.5-13t-2.5-15q0-8 2.5-15t8.5-13l84-84q11-11 28-11t28 11q11 11 11 28t-11 28l-16 16h3q134 0 227 93t93 227q0 109-65 194T567-132Z');
export const IconCheck = i960('m382-354 339-339q12-12 28-12t28 12q12 12 12 28.5T777-636L410-268q-12 12-28 12t-28-12L182-440q-12-12-11.5-28.5T183-497q12-12 28.5-12t28.5 12l142 143Z');
export const IconEqualizer = i960('M160-200v-320h100v320H160Zm180 0v-560h100v560H340Zm180 0v-240h100v240H520Zm180 0v-440h100v440H700Z');
export const IconPip = i960('M520-320h240q17 0 28.5-11.5T800-360v-160q0-17-11.5-28.5T760-560H520q-17 0-28.5 11.5T480-520v160q0 17 11.5 28.5T520-320ZM160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h640q33 0 56.5 23.5T880-720v480q0 33-23.5 56.5T800-160H160Zm0-80h640v-480H160v480Zm0 0v-480 480Z');

let logoIdSeq = 0;

export const Logo = (): JSX.Element => {
  const [uid] = useState(() => `ep-p${++logoIdSeq}`);
  const bgId = `${uid}-bg`;
  const rimId = `${uid}-rim`;
  const sheenId = `${uid}-sheen`;
  const aId = `${uid}-a`;
  const bId = `${uid}-b`;
  const cId = `${uid}-c`;
  const clipId = `${uid}-clip`;
  return (
    <span className="brand" aria-hidden>
      <svg viewBox="0 0 48 48" width="30" height="30" fill="none">
        <defs>
          <linearGradient id={bgId} x1="4" y1="2" x2="44" y2="46" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#1B152B" />
            <stop offset="52%" stopColor="#0E0B18" />
            <stop offset="100%" stopColor="#07070D" />
          </linearGradient>
          <linearGradient id={rimId} x1="3" y1="3" x2="45" y2="45" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FF2E5B" stopOpacity="0.92" />
            <stop offset="52%" stopColor="#8B5CF6" stopOpacity="0.86" />
            <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.92" />
          </linearGradient>
          <linearGradient id={sheenId} x1="24" y1="2" x2="24" y2="24" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.16" />
            <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={aId} x1="17" y1="12" x2="36" y2="35" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FF2E5B" />
            <stop offset="56%" stopColor="#C026D3" />
            <stop offset="100%" stopColor="#7C3AED" />
          </linearGradient>
          <linearGradient id={bId} x1="18" y1="13" x2="37" y2="25" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FF6B8A" stopOpacity="0.92" />
            <stop offset="54%" stopColor="#C084FC" stopOpacity="0.68" />
            <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.94" />
          </linearGradient>
          <linearGradient id={cId} x1="22" y1="24" x2="37" y2="34" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#8B5CF6" stopOpacity="0.82" />
            <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.94" />
          </linearGradient>
          <clipPath id={clipId}>
            <path d="M17.5 15.3 L17.5 32.7 Q17.5 35.5 19.93 34.1 L35.07 25.4 Q37.5 24 35.07 22.6 L19.93 13.9 Q17.5 12.5 17.5 15.3 Z" />
          </clipPath>
        </defs>
        <rect x="2" y="2" width="44" height="44" rx="12.5" fill={`url(#${bgId})`} stroke={`url(#${rimId})`} strokeWidth="1.5" />
        <rect x="3" y="3" width="42" height="21" rx="11.5" fill={`url(#${sheenId})`} />
        <g clipPath={`url(#${clipId})`}>
          <rect x="16" y="11" width="23" height="26" fill={`url(#${aId})`} />
          <polygon points="17.5,12.5 37.5,24 23.6,24" fill={`url(#${bId})`} />
          <polygon points="23.6,24 37.5,24 17.5,35.5" fill={`url(#${cId})`} opacity="0.68" />
          <path d="M17.5 12.5 L23.6 24 L37.5 24" stroke="#FFFFFF" strokeOpacity="0.45" strokeWidth="0.9" strokeLinejoin="round" />
          <path d="M23.6 24 L17.5 35.5" stroke="#07070D" strokeOpacity="0.28" strokeWidth="0.8" />
        </g>
        <path d="M17.5 15.3 L17.5 32.7 Q17.5 35.5 19.93 34.1 L35.07 25.4 Q37.5 24 35.07 22.6 L19.93 13.9 Q17.5 12.5 17.5 15.3 Z" stroke="#FFFFFF" strokeOpacity="0.32" strokeWidth="0.85" />
      </svg>
      <span className="brand-name">easy<b>PLAY</b></span>
    </span>
  );
};

export const IconWatchParty = i24('M20,3H4C2.9,3,2,3.9,2,5v9c0,1.1,0.9,2,2,2h16c1.1,0,2-0.9,2-2V5C22,3.9,21.1,3,20,3zM20,14H4V5h16V14zM10,12.5l4.5-3L10,6.5V12.5zM8,18c-1.1,0-3,0.55-3,1.75V21h6v-1.25C11,18.55,9.1,18,8,18zM16,18c-1.1,0-3,0.55-3,1.75V21h6v-1.25C19,18.55,17.1,18,16,18z');
export const IconCopy = i24('M16,1H4C2.9,1,2,1.9,2,3v14h2V3h12V1zM19,5H8C6.9,5,6,5.9,6,7v14c0,1.1,0.9,2,2,2h11c1.1,0,2-0.9,2-2V7C21,5.9,20.1,5,19,5zM19,21H8V7h11V21z');
export const IconClose = i24('M19,6.41L17.59,5 12,10.59 6.41,5 5,6.41 10.59,12 5,17.59 6.41,19 12,13.41 17.59,19 19,17.59 13.41,12z');
export const IconChat = i24('M20,2H4C2.9,2,2,2.9,2,4v18l4-4h14c1.1,0,2-0.9,2-2V4C22,2.9,21.1,2,20,2zM20,16H5.17L4,17.17V4h16V16zM7,9h10v2H7V9zM7,6h10v2H7V6zM7,12h7v2H7V12z');
export const IconQueue = i24('M3,10h11v2H3V10zM3,6h11v2H3V6zM3,14h7v2H3V14zM16,13v8l6-4L16,13z');
export const IconPoll = i24('M19,3H5C3.9,3,3,3.9,3,5v14c0,1.1,0.9,2,2,2h14c1.1,0,2-0.9,2-2V5C21,3.9,20.1,3,19,3zM19,19H5V5h14V19zM7,10h2v7H7V10zM11,7h2v10h-2V7zM15,13h2v4h-2V13z');
export const IconSend = i24('M2.01,21L23,12 2.01,3 2,10l15,2 -15,2z');
export const IconMicOff = i24('M19,11h-1.7c0,0.74-0.16,1.43-0.43,2.05l1.23,1.23C18.66,13.3,19,12.19,19,11zM14.98,11.17C14.99,11.11,15,11.06,15,11V5c0-1.66-1.34-3-3-3S9,3.34,9,5v0.18L14.98,11.17zM4.27,3L3,4.27l6.01,6.01V11c0,1.66,1.33,3,2.99,3c0.22,0,0.44-0.03,0.65-0.08l1.66,1.66C13.6,15.84,12.82,16,12,16c-2.76,0-5.3-2.1-5.3-5.1H5c0,3.41,2.72,6.23,6,6.72V21h2v-3.28c0.91-0.13,1.77-0.45,2.54-0.9L19.73,21L21,19.73L4.27,3z');
export const IconCamera = i24('M17,10.5V7c0-0.55-0.45-1-1-1H4C3.45,6,3,6.45,3,7v10c0,0.55,0.45,1,1,1h12c0.55,0,1-0.45,1-1v-3.5l4,4v-11L17,10.5z');
export const IconCameraOff = i24('M21,6.5l-4,4V7c0-0.55-0.45-1-1-1H9.82L21,17.18V6.5zM3.27,2L2,3.27L4.73,6H4C3.45,6,3,6.45,3,7v10c0,0.55,0.45,1,1,1h12c0.21,0,0.39-0.08,0.54-0.18L19.73,21L21,19.73L3.27,2z');
export const IconCameraFlip = i24('M20,5h-3.17L15,3H9L7.17,5H4C2.9,5,2,5.9,2,7v12c0,1.1,0.9,2,2,2h16c1.1,0,2-0.9,2-2V7C22,5.9,21.1,5,20,5zM20,19H4V7h4.05l1.83-2h4.24l1.83,2H20V19zM12,8c-2.21,0-4,1.79-4,4h1.5c0-1.38,1.12-2.5,2.5-2.5c0.69,0,1.31,0.28,1.76,0.74L12.5,11.5H16V8l-1.18,1.18C14.1,8.45,13.1,8,12,8zM14.5,12c0,1.38-1.12,2.5-2.5,2.5c-0.69,0-1.31-0.28-1.76-0.74L11.5,12.5H8V16l1.18-1.18C9.9,15.55,10.9,16,12,16c2.21,0,4-1.79,4-4H14.5z');
export const IconScreenShare = i24('M20,18c1.1,0,1.99-0.9,1.99-2L22,6c0-1.11-0.9-2-2-2H4C2.89,4,2,4.89,2,6v10c0,1.1,0.89,2,2,2H0v2h24v-2H20zM4,16V6h16v10.01L4,16zM13,14v-3.5l2.5,2.5l1.4-1.4L12,6.7L7.1,11.6l1.4,1.4L11,10.5V14H13z');
export const IconVolumeMute = i960('m616-320-56-56 104-104-104-104 56-56 104 104 104-104 56 56-104 104 104 104-56 56-104-104-104 104Zm-496-40v-240h160l200-200v640L280-360H120Zm280-246-86 86H200v160h114l86 86v-332Z');
export const IconFloatWindow = i24('M19,11h-8v6h8V11zM23,19V5c0-1.1-0.9-2-2-2H3C1.9,3,1,3.9,1,5v14c0,1.1,0.9,2,2,2h18C22.1,21,23,20.1,23,19zM21,19H3V5h18V19z');
export const IconPinDock = i24('M16,12V4h1V2H7v2h1v8l-2,2v2h5.2v6h1.6v-6H18v-2L16,12z');
export const IconMinimize = i24('M19,13H5v-2h14v2z');
export const IconExpand = i24('M7,14H5v5h5v-2H7V14zM5,10h2V7h3V5H5V10zM17,17h-3v2h5v-5h-2V17zM14,5v2h3v3h2V5H14z');
export const IconDice = i24('M19,3H5C3.9,3,3,3.9,3,5v14c0,1.1,0.9,2,2,2h14c1.1,0,2-0.9,2-2V5C21,3.9,20.1,3,19,3zM19,19H5V5h14V19zM7.5,9A1.5,1.5,0,1,0,7.5,6A1.5,1.5,0,0,0,7.5,9zM16.5,18A1.5,1.5,0,1,0,16.5,15A1.5,1.5,0,0,0,16.5,18zM12,13.5A1.5,1.5,0,1,0,12,10.5A1.5,1.5,0,0,0,12,13.5zM16.5,9A1.5,1.5,0,1,0,16.5,6A1.5,1.5,0,0,0,16.5,9zM7.5,18A1.5,1.5,0,1,0,7.5,15A1.5,1.5,0,0,0,7.5,18z');
export const IconCoin = i24('M12,2C6.48,2,2,6.48,2,12s4.48,10,10,10s10-4.48,10-10S17.52,2,12,2zM12,20c-4.41,0-8-3.59-8-8s3.59-8,8-8s8,3.59,8,8S16.41,20,12,20zM12,6c-3.31,0-6,2.69-6,6s2.69,6,6,6s6-2.69,6-6S15.31,6,12,6zM13,15h-2V9h2V15z');
export const IconLock = i24('M18,8h-1V6c0-2.76-2.24-5-5-5S7,3.24,7,6v2H6c-1.1,0-2,0.9-2,2v10c0,1.1,0.9,2,2,2h12c1.1,0,2-0.9,2-2V10C20,8.9,19.1,8,18,8zM9,6c0-1.66,1.34-3,3-3s3,1.34,3,3v2H9V6zM18,20H6V10h12V20zM12,17c1.1,0,2-0.9,2-2s-0.9-2-2-2s-2,0.9-2,2S10.9,17,12,17z');
export const IconUnlock = i24('M18,8h-1V6c0-2.76-2.24-5-5-5C9.83,1,7.99,2.39,7.31,4.33l1.89,0.64C9.59,3.82,10.69,3,12,3c1.66,0,3,1.34,3,3v2H6c-1.1,0-2,0.9-2,2v10c0,1.1,0.9,2,2,2h12c1.1,0,2-0.9,2-2V10C20,8.9,19.1,8,18,8zM18,20H6V10h12V20zM12,17c1.1,0,2-0.9,2-2s-0.9-2-2-2s-2,0.9-2,2S10.9,17,12,17z');
export const IconLink = i24('M3.9,12c0-1.71,1.39-3.1,3.1-3.1h4V7H7c-2.76,0-5,2.24-5,5s2.24,5,5,5h4v-1.9H7C5.29,15.1,3.9,13.71,3.9,12zM8,13h8v-2H8V13zM17,7h-4v1.9h4c1.71,0,3.1,1.39,3.1,3.1s-1.39,3.1-3.1,3.1h-4V17h4c2.76,0,5-2.24,5-5S19.76,7,17,7z');
export const IconQrCode = i24('M3,11h8V3H3V11zM5,5h4v4H5V5zM3,21h8v-8H3V21zM5,15h4v4H5V15zM13,3v8h8V3H13zM19,9h-4V5h4V9zM19,19h2v2h-2V19zM13,13h2v2h-2V13zM15,15h2v2h-2V15zM13,17h2v2h-2V17zM15,19h2v2h-2V19zM17,17h2v2h-2V17zM17,13h2v2h-2V13zM19,15h2v2h-2V15z');
export const IconCrown = i24('M5,16L3,5l5.5,5L12,4l3.5,6L21,5l-2,11H5zM19,19c0,0.55-0.45,1-1,1H6c-0.55,0-1-0.45-1-1v-1h14V19z');

export const IconShapeCircle = ({ size = 16, className }: IconProps): ReactNode => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={className} aria-hidden>
    <circle cx="12" cy="12" r="8" />
  </svg>
);

export const IconShapeSquircle = ({ size = 16, className }: IconProps): ReactNode => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={className} aria-hidden>
    <rect x="4" y="4" width="16" height="16" rx="5.5" />
  </svg>
);

export const IconShapeBox = ({ size = 16, className }: IconProps): ReactNode => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={className} aria-hidden>
    <rect x="3" y="6" width="18" height="12" rx="2.5" />
  </svg>
);

export const IconShapePortrait = ({ size = 16, className }: IconProps): ReactNode => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={className} aria-hidden>
    <rect x="6.5" y="3" width="11" height="18" rx="3" />
  </svg>
);

export const IconShapePill = ({ size = 16, className }: IconProps): ReactNode => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={className} aria-hidden>
    <rect x="2.5" y="6.5" width="19" height="11" rx="5.5" />
  </svg>
);

export const IconShapeHex = ({ size = 16, className }: IconProps): ReactNode => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" className={className} aria-hidden>
    <polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5" />
  </svg>
);

export function PartyShapeIcon({ shape, size = 15, className }: { shape: string; size?: number; className?: string }): ReactNode {
  if (shape === 'squircle') return <IconShapeSquircle size={size} className={className} />;
  if (shape === 'box') return <IconShapeBox size={size} className={className} />;
  if (shape === 'portrait') return <IconShapePortrait size={size} className={className} />;
  if (shape === 'pill') return <IconShapePill size={size} className={className} />;
  if (shape === 'hex') return <IconShapeHex size={size} className={className} />;
  return <IconShapeCircle size={size} className={className} />;
}

let rxSeq = 0;

export function PartyReactionGlyph({ emoji, size = 18, className }: { emoji: string; size?: number; className?: string }): ReactNode {
  const [uid] = useState(() => `ep-rx${++rxSeq}`);
  const gid = `${uid}-g`;
  const g2 = `${uid}-s`;
  if (emoji === '👍') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
        <defs>
          <linearGradient id={gid} x1="4" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FDE047" />
            <stop offset="55%" stopColor="#F59E0B" />
            <stop offset="100%" stopColor="#EA580C" />
          </linearGradient>
        </defs>
        <rect x="2.5" y="10" width="4.2" height="10.5" rx="1.6" fill="#6366F1" />
        <path d="M8.5 10.2 L11.7 3.4 C12.4 2.1 14.3 2.5 14.3 4.2 L14.1 8.5 H19.2 C20.7 8.5 21.8 9.9 21.4 11.4 L19.8 18.2 C19.5 19.6 18.3 20.5 16.9 20.5 H9.2 C8.3 20.5 7.8 19.8 7.8 19 V11 C7.8 10.6 8.1 10.3 8.5 10.2 Z" fill={`url(#${gid})`} />
        <path d="M12.3 5.2 L13.1 8.4" stroke="#FEF9C3" strokeOpacity="0.6" strokeWidth="1" strokeLinecap="round" />
      </svg>
    );
  }
  if (emoji === '❤️') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
        <defs>
          <linearGradient id={gid} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FB7185" />
            <stop offset="52%" stopColor="#F43F5E" />
            <stop offset="100%" stopColor="#BE123C" />
          </linearGradient>
        </defs>
        <path d="M12 21.1 C11.5 21.1 3 15.1 3 8.8 C3 5.6 5.5 3.2 8.4 3.2 C10.1 3.2 11.4 4.1 12 5.3 C12.6 4.1 13.9 3.2 15.6 3.2 C18.5 3.2 21 5.6 21 8.8 C21 15.1 12.5 21.1 12 21.1 Z" fill={`url(#${gid})`} />
        <path d="M6.4 7.5 C6.8 6.2 8.1 5.4 9.4 5.7" stroke="#FFF1F2" strokeOpacity="0.72" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (emoji === '🔥') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
        <defs>
          <linearGradient id={gid} x1="12" y1="2" x2="12" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FDE047" />
            <stop offset="48%" stopColor="#F97316" />
            <stop offset="100%" stopColor="#E11D48" />
          </linearGradient>
          <linearGradient id={g2} x1="12" y1="11" x2="12" y2="20" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FEF08A" />
            <stop offset="100%" stopColor="#FB923C" />
          </linearGradient>
        </defs>
        <path d="M12.6 2.3 C12.6 2.3 18.6 6.4 18.6 12.7 C18.6 17.7 15.4 21.5 11.8 21.5 C8.1 21.5 5 18.2 5 13.5 C5 10.6 6.4 8.2 8.1 6.7 C8.1 6.7 8.4 9.3 9.7 9.9 C9.5 6.9 10.8 4.1 12.6 2.3 Z" fill={`url(#${gid})`} />
        <path d="M12 12 C12 12 14.8 14 14.8 16.6 C14.8 18.7 13.5 20.1 11.9 20.1 C10.4 20.1 9.2 18.7 9.2 16.9 C9.2 15.1 10.6 13.4 12 12 Z" fill={`url(#${g2})`} />
      </svg>
    );
  }
  if (emoji === '😂') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
        <defs>
          <radialGradient id={gid} cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#FEF08A" />
            <stop offset="62%" stopColor="#FBBF24" />
            <stop offset="100%" stopColor="#D97706" />
          </radialGradient>
        </defs>
        <circle cx="12" cy="12" r="9.5" fill={`url(#${gid})`} />
        <path d="M7.2 9.6 Q8.6 8.2 10 9.6 M14 9.6 Q15.4 8.2 16.8 9.6" stroke="#78350F" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M7.6 13.2 H16.4 C16.1 16.4 14.2 18.2 12 18.2 C9.8 18.2 7.9 16.4 7.6 13.2 Z" fill="#78350F" />
        <path d="M8.5 13.2 H15.5 V14.5 H8.5 Z" fill="#FFFFFF" />
        <circle cx="5.2" cy="12.6" r="1.4" fill="#38BDF8" />
        <circle cx="18.8" cy="12.6" r="1.4" fill="#38BDF8" />
      </svg>
    );
  }
  if (emoji === '😮') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
        <defs>
          <radialGradient id={gid} cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#FEF08A" />
            <stop offset="65%" stopColor="#FBBF24" />
            <stop offset="100%" stopColor="#D97706" />
          </radialGradient>
        </defs>
        <circle cx="12" cy="12" r="9.5" fill={`url(#${gid})`} />
        <circle cx="9" cy="9.6" r="1.3" fill="#78350F" />
        <circle cx="15" cy="9.6" r="1.3" fill="#78350F" />
        <ellipse cx="12" cy="15.4" rx="2.3" ry="2.9" fill="#78350F" />
      </svg>
    );
  }
  if (emoji === '🎉') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
        <defs>
          <linearGradient id={gid} x1="4" y1="20" x2="18" y2="6" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#F43F5E" />
            <stop offset="55%" stopColor="#A855F7" />
            <stop offset="100%" stopColor="#38BDF8" />
          </linearGradient>
        </defs>
        <path d="M3.6 20.4 L8.4 8.6 L15.4 15.6 Z" fill={`url(#${gid})`} />
        <circle cx="16.5" cy="5.2" r="1.5" fill="#FDE047" />
        <circle cx="19.6" cy="9.8" r="1.3" fill="#38BDF8" />
        <path d="M12.2 3.2 L12.9 6 M19.5 14.5 L21.4 15.8 M10.6 7.4 Q12.8 5.2 14.8 7.5" stroke="#FB7185" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (emoji === '😢') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
        <defs>
          <radialGradient id={gid} cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#BAE6FD" />
            <stop offset="62%" stopColor="#38BDF8" />
            <stop offset="100%" stopColor="#0284C7" />
          </radialGradient>
        </defs>
        <circle cx="12" cy="12" r="9.5" fill={`url(#${gid})`} />
        <circle cx="9" cy="10.2" r="1.25" fill="#0F172A" />
        <circle cx="15" cy="10.2" r="1.25" fill="#0F172A" />
        <path d="M9 16.4 Q12 13.8 15 16.4" stroke="#0F172A" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M16.2 12.2 C16.2 12.2 18 14.4 18 15.5 A1.8 1.8 0 1 1 14.4 15.5 C14.4 14.4 16.2 12.2 16.2 12.2 Z" fill="#E0F2FE" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
      <defs>
        <linearGradient id={gid} x1="4" y1="4" x2="20" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FDE047" />
          <stop offset="100%" stopColor="#F59E0B" />
        </linearGradient>
      </defs>
      <path d="M6.4 14.4 L10.2 6.8 C10.7 5.8 12.1 6.3 11.7 7.4 L9.8 11.2 L13.8 7.8 C14.6 7 15.8 8 15 8.9 L12.2 12 L16.2 9.8 C17.1 9.2 18 10.4 17 11.1 L12.4 14.5 L15.4 13.6 C16.3 13.3 16.8 14.5 15.8 15 L10.2 18.2 C8.5 19.1 6.4 18.2 5.8 16.4 C5.5 15.6 5.9 14.9 6.4 14.4 Z" fill={`url(#${gid})`} />
      <path d="M6 4.2 L7.2 6.4 M10 2.8 L10.4 5.2 M18.2 5 L16.5 6.8" stroke="#FDE047" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}
