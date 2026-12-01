// Day-night cycle and weather state. Pure CPU state; the renderer derives all colours on the GPU.
import * as THREE from 'three';

export type WeatherKind = 'clear' | 'cloudy' | 'rain' | 'storm' | 'snow';

export const WEATHER_LABEL: Record<WeatherKind, string> = {
  clear: '晴',
  cloudy: '多云',
  rain: '雨',
  storm: '暴雨',
  snow: '雪',
};

export const WEATHER_ORDER: WeatherKind[] = ['clear', 'cloudy', 'rain', 'storm', 'snow'];

interface WeatherTarget {
  cloud: number;
  overcast: number;
  rain: number;
  snow: number;
  fog: number;
  wind: number;
}

const TARGETS: Record<WeatherKind, WeatherTarget> = {
  clear: { cloud: 0.34, overcast: 0, rain: 0, snow: 0, fog: 1, wind: 3 },
  cloudy: { cloud: 0.66, overcast: 0.3, rain: 0, snow: 0, fog: 1.4, wind: 5 },
  rain: { cloud: 0.92, overcast: 0.78, rain: 0.6, snow: 0, fog: 2.6, wind: 7 },
  storm: { cloud: 1, overcast: 0.93, rain: 1, snow: 0, fog: 3.8, wind: 13 },
  snow: { cloud: 0.88, overcast: 0.72, rain: 0, snow: 1, fog: 2.4, wind: 4 },
};

const SUN_IRRADIANCE = 20;
const MOON_IRRADIANCE = 0.3;

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

export class Environment {
  /** Hours, 0..24. */
  timeOfDay = 7.15;
  /** Game hours per real second (0 = frozen). Default: a full day in 24 minutes. */
  daySpeed = 1 / 60;
  weather: WeatherKind = 'clear';

  // smoothed weather state
  cloud = TARGETS.clear.cloud;
  overcast = 0;
  rain = 0;
  snow = 0;
  fog = 1;
  wind = 3;
  /** 0..1 how wet exposed surfaces are; lags behind rain. */
  wetness = 0;
  /** 0..1 puddle fill level. */
  puddles = 0;
  /** 0..1 accumulated snow cover. */
  snowCover = 0;

  readonly sunDir = new THREE.Vector3();
  readonly moonDir = new THREE.Vector3();
  /** Direction toward the directional light that casts shadows (sun or moon). */
  readonly lightDir = new THREE.Vector3();
  /** Fixed rotation axis of the sun path; used as the roll reference of the shadow basis. */
  readonly lightAxis = new THREE.Vector3();
  readonly lightTint = new THREE.Vector3(1, 1, 1);
  sunAzimuth = 0;
  mainIsSun = true;
  /** Irradiance of the main light before atmosphere and weather. */
  mainIrradiance = SUN_IRRADIANCE;
  /** Multiplier on direct light from cloud cover. */
  directAtten = 1;
  sunIrradiance = SUN_IRRADIANCE;
  moonSkyIrradiance = 0;
  starVisibility = 0;
  sunDiscVisibility = 1;
  /** Seconds of accumulated animation time (wind, ripples, water). */
  time = 0;
  /** Cloud scroll offsets (fractions of the cloud tile). */
  readonly cloudOffsetA = new THREE.Vector2();
  readonly cloudOffsetB = new THREE.Vector2();
  readonly windDir = new THREE.Vector2(0.8, 0.6);

  private east = new THREE.Vector3(0.22, 0, -0.975).normalize();
  private tilt = new THREE.Vector3();

  constructor() {
    // "south" is horizontal and perpendicular to east; the sun path is tilted toward it
    const south = new THREE.Vector3(-this.east.z, 0, this.east.x);
    this.tilt.copy(south).multiplyScalar(0.46).add(new THREE.Vector3(0, 1, 0)).normalize();
    this.lightAxis.crossVectors(this.east, this.tilt).normalize();
    this.update(0);
  }

  setWeather(kind: WeatherKind, instant = false): void {
    this.weather = kind;
    if (instant) {
      const t = TARGETS[kind];
      this.cloud = t.cloud;
      this.overcast = t.overcast;
      this.rain = t.rain;
      this.snow = t.snow;
      this.fog = t.fog;
      this.wind = t.wind;
      this.wetness = t.rain > 0 ? 1 : 0;
      this.puddles = t.rain > 0 ? Math.min(1, 0.55 + t.rain * 0.45) : 0;
      this.snowCover = t.snow > 0 ? 1 : 0;
    }
  }

  update(dt: number): void {
    this.time += dt;
    this.timeOfDay = (this.timeOfDay + dt * this.daySpeed + 24) % 24;

    const t = TARGETS[this.weather];
    const k = 1 - Math.exp(-dt / 5);
    this.cloud += (t.cloud - this.cloud) * k;
    this.overcast += (t.overcast - this.overcast) * k;
    this.rain += (t.rain - this.rain) * k;
    this.snow += (t.snow - this.snow) * k;
    this.fog += (t.fog - this.fog) * k;
    this.wind += (t.wind - this.wind) * k;
    // surfaces get wet quickly and dry slowly; snow accumulates slowly and melts when it stops
    if (this.rain > 0.05) {
      this.wetness = Math.min(1, this.wetness + dt * 0.08 * (0.5 + this.rain));
      this.puddles = Math.min(0.55 + this.rain * 0.45, this.puddles + dt * 0.035 * (0.5 + this.rain));
    } else {
      this.wetness = Math.max(0, this.wetness - dt * 0.012);
      this.puddles = Math.max(0, this.puddles - dt * 0.008);
    }
    if (this.snow > 0.05) this.snowCover = Math.min(1, this.snowCover + dt * 0.03 * this.snow);
    else this.snowCover = Math.max(0, this.snowCover - dt * 0.01);

    // sun on a tilted circle: rises in the "east", culminates toward the "south"
    const ang = ((this.timeOfDay - 6) / 24) * Math.PI * 2;
    this.sunDir.copy(this.east).multiplyScalar(Math.cos(ang)).addScaledVector(this.tilt, Math.sin(ang)).normalize();
    this.moonDir.copy(this.sunDir).multiplyScalar(-1);
    this.sunAzimuth = Math.atan2(this.sunDir.x, -this.sunDir.z);

    const sy = this.sunDir.y;
    // Only one directional light casts shadows. The sun fades out before it reaches the horizon cut-off
    // and the moon fades in afterwards, so the hand-over happens while both contribute nothing.
    this.mainIsSun = sy > -0.05;
    if (this.mainIsSun) {
      this.lightDir.copy(this.sunDir);
      this.mainIrradiance = SUN_IRRADIANCE * smoothstep(-0.05, 0.035, sy);
      this.lightTint.set(1, 1, 1);
    } else {
      this.lightDir.copy(this.moonDir);
      this.mainIrradiance = MOON_IRRADIANCE * smoothstep(0.05, 0.16, -sy);
      this.lightTint.set(0.62, 0.78, 1);
    }
    this.directAtten = 1 - 0.93 * this.overcast;
    this.sunIrradiance = SUN_IRRADIANCE;
    this.moonSkyIrradiance = MOON_IRRADIANCE * smoothstep(-0.02, 0.12, -sy);
    this.starVisibility = smoothstep(0.02, -0.16, sy) * (1 - this.overcast) * (1 - this.overcast);
    this.sunDiscVisibility = (1 - this.overcast) * (1 - this.overcast);

    const windSpeed = this.wind;
    this.cloudOffsetA.x = (this.cloudOffsetA.x + (this.windDir.x * windSpeed * dt * 4) / 8192) % 1;
    this.cloudOffsetA.y = (this.cloudOffsetA.y + (this.windDir.y * windSpeed * dt * 4) / 8192) % 1;
    this.cloudOffsetB.x = (this.cloudOffsetB.x + (this.windDir.x * windSpeed * dt * 6) / 2048) % 1;
    this.cloudOffsetB.y = (this.cloudOffsetB.y + (this.windDir.y * windSpeed * dt * 6) / 2048) % 1;
  }

  /** "07:24" */
  timeText(): string {
    const h = Math.floor(this.timeOfDay);
    const m = Math.floor((this.timeOfDay - h) * 60);
    return `${h < 10 ? '0' : ''}${h}:${m < 10 ? '0' : ''}${m}`;
  }

  /** Extra low-lying mist around dawn (drives the god rays of the opening view). */
  dawnMist(): number {
    const d = Math.min(Math.abs(this.timeOfDay - 6.6), 24 - Math.abs(this.timeOfDay - 6.6));
    return Math.max(0, 1 - d / 2.4);
  }
}
