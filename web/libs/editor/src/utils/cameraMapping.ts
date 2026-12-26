/**
 * 机位间地面点位映射（TypeScript 模块）
 *
 * 输入当前机位像素点与两端机位参数，输出该点在目标机位上的像素坐标。
 * 数学逻辑与 lbk_track_player.js（C++ 版移植）保持一致：
 *   源像素 -> 去畸变 -> 相机射线 -> 与地面求交 -> 世界坐标
 *   -> 目标机位外参变换 -> 重投影与畸变 -> 目标像素
 *
 * 地面默认自动识别：根据机位姿态取图片竖直方向对应的世界轴作为高度轴
 * （支持常见的 Y 向上和 Z 向上两套坐标系），地面坐标为 0。
 */

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export type Vec3 = [number, number, number];

export interface CameraParams {
  readonly imageSize: ImageSize;
  readonly fov?: number;
  readonly pos?: Vec3;
  readonly euler?: Vec3;
  /** 3x3 内参，行优先，共 9 个数 */
  readonly intrinsicK: readonly number[];
  /** 4x4 相机 -> 世界外参，行优先，共 16 个数 */
  readonly cam2worldExtrinsicRt: readonly number[];
  /** 畸变系数 k1 k2 p1 p2 k3 */
  readonly distCoeff: readonly number[];
}

export type MappingFailureReason =
  | "invalid_point"
  | "invalid_camera_params"
  | "ray_not_towards_ground"
  | "intersection_behind_camera"
  | "target_behind_camera"
  | "roundtrip_failed";

export interface MappingResult {
  readonly ok: boolean;
  readonly x: number | null;
  readonly y: number | null;
  readonly reason?: MappingFailureReason;
}

export type UpAxis = "x" | "y" | "z";

export interface MapPointOptions {
  /** 是否执行往返校验，默认 true */
  readonly validateRoundTrip?: boolean;
  /** 世界坐标高度轴，默认 "auto"（根据源机位姿态自动判断） */
  readonly upAxis?: UpAxis | "auto";
}

const DEFAULT_IMAGE_SIZE: ImageSize = { width: 3840, height: 2160 };
const ROUNDTRIP_ERR2_MAX = 0.0001;
const UNDISTORT_ITERS = 50;

const FIELD_COUNTS: Record<string, number> = {
  image_size: 2,
  fov: 1,
  pos: 3,
  euler: 3,
  intrinsic_k: 9,
  cam2world_extrinsic_rt: 16,
  dist_coeff: 5,
};

interface PreparedCamera {
  readonly K: readonly number[];
  readonly R: readonly number[];
  readonly t: readonly number[];
  readonly dist: readonly number[];
}

type InternalResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: MappingFailureReason };

function mulMat3Vec3(m: readonly number[], v: readonly number[]): Vec3 {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

function mulMat3TVec3(m: readonly number[], v: readonly number[]): Vec3 {
  return [
    m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
    m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
    m[2] * v[0] + m[5] * v[1] + m[8] * v[2],
  ];
}

function distortNormalized(x: number, y: number, dist: readonly number[]): [number, number] {
  const k1 = dist[0];
  const k2 = dist[1];
  const p1 = dist[2];
  const p2 = dist[3];
  const k3 = dist[4];

  const r2 = x * x + y * y;
  const r4 = r2 * r2;
  const r6 = r4 * r2;
  const radial = 1 + k1 * r2 + k2 * r4 + k3 * r6;

  const xd = x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x);
  const yd = y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y;
  return [xd, yd];
}

function undistortPixelToNormalized(u: number, v: number, cam: PreparedCamera): [number, number] {
  const K = cam.K;
  const fx = K[0];
  const fy = K[4];
  const cx = K[2];
  const cy = K[5];
  const s = K[8];

  const xd = (u * s - cx) / fx;
  const yd = (v * s - cy) / fy;

  let x = xd;
  let y = yd;
  for (let i = 0; i < UNDISTORT_ITERS; ++i) {
    const [xp, yp] = distortNormalized(x, y, cam.dist);
    x += xd - xp;
    y += yd - yp;
  }
  return [x, y];
}

const AXIS_INDEX: Record<UpAxis, number> = { x: 0, y: 1, z: 2 };

/** 根据相机姿态（图片 Y 轴对应的世界方向）自动识别世界高度轴 */
function detectUpAxis(cam: PreparedCamera): UpAxis {
  const R = cam.R;
  // R 第二列 = 相机 +Y（图片向下）在世界坐标系中的方向，其竖直分量最大
  const vertical = [Math.abs(R[1]), Math.abs(R[4]), Math.abs(R[7])];

  if (vertical[0] >= vertical[1] && vertical[0] >= vertical[2]) return "x";
  if (vertical[1] >= vertical[2]) return "y";
  return "z";
}

/** 像素 -> 地面（高度轴坐标 = 0）世界点 */
function pixelToGroundDirect(u: number, v: number, cam: PreparedCamera, upIndex: number): InternalResult<Vec3> {
  const { R, t } = cam;
  const [nx, ny] = undistortPixelToNormalized(u, v, cam);
  const dCam: Vec3 = [nx, ny, 1];
  const dWorld = mulMat3Vec3(R, dCam);

  const height = t[upIndex];
  const verticalSpeed = dWorld[upIndex];

  // 相机位于地面一侧时，射线必须朝向地面平面；平行或背向地面均无法相交
  if (height * verticalSpeed >= -1e-9) {
    return { ok: false, reason: "ray_not_towards_ground" };
  }

  const lambda = -height / verticalSpeed;

  if (lambda <= 0) {
    return { ok: false, reason: "intersection_behind_camera" };
  }

  const P: Vec3 = [t[0] + lambda * dWorld[0], t[1] + lambda * dWorld[1], t[2] + lambda * dWorld[2]];

  P[upIndex] = 0;
  return { ok: true, value: P };
}

/** 世界点 -> 像素 */
function projectWorldToPixelDirect(PWorld: readonly number[], cam: PreparedCamera): InternalResult<Point2D> {
  const { R, t, K } = cam;
  const pRel = [PWorld[0] - t[0], PWorld[1] - t[1], PWorld[2] - t[2]];
  const PCam = mulMat3TVec3(R, pRel);
  const Z = PCam[2];

  if (Math.abs(Z) < 1e-12) {
    return { ok: false, reason: "target_behind_camera" };
  }

  const x = PCam[0] / Z;
  const y = PCam[1] / Z;
  const [xd, yd] = distortNormalized(x, y, cam.dist);
  const ph0 = K[0] * xd + K[1] * yd + K[2];
  const ph1 = K[3] * xd + K[4] * yd + K[5];
  const ph2 = K[6] * xd + K[7] * yd + K[8];

  if (Math.abs(ph2) < 1e-12) {
    return { ok: false, reason: "target_behind_camera" };
  }

  return { ok: true, value: { x: ph0 / ph2, y: ph1 / ph2 } };
}

function pixelToGroundChecked(
  u: number,
  v: number,
  cam: PreparedCamera,
  upIndex: number,
): InternalResult<Vec3> {
  const ground = pixelToGroundDirect(u, v, cam, upIndex);

  if (!ground.ok) return ground;

  const back = projectWorldToPixelDirect(ground.value, cam);

  if (!back.ok) {
    return { ok: false, reason: "roundtrip_failed" };
  }

  const dx = back.value.x - u;
  const dy = back.value.y - v;

  if (dx * dx + dy * dy > ROUNDTRIP_ERR2_MAX) {
    return { ok: false, reason: "roundtrip_failed" };
  }
  return ground;
}

function projectWorldToPixelChecked(
  PWorld: readonly number[],
  cam: PreparedCamera,
  upIndex: number,
): InternalResult<Point2D> {
  const projected = projectWorldToPixelDirect(PWorld, cam);

  if (!projected.ok) return projected;

  const back = pixelToGroundDirect(projected.value.x, projected.value.y, cam, upIndex);

  if (!back.ok) {
    return { ok: false, reason: "roundtrip_failed" };
  }

  const dx = back.value[0] - PWorld[0];
  const dy = back.value[1] - PWorld[1];
  const dz = back.value[2] - PWorld[2];

  if (dx * dx + dy * dy + dz * dz > ROUNDTRIP_ERR2_MAX) {
    return { ok: false, reason: "roundtrip_failed" };
  }
  return projected;
}

/**
 * 解析机位参数文本。
 *
 * 支持多行或单行拼接，字段顺序任意，例如：
 *   image_size 3840 2160
 *   fov 0.2955163871
 *   pos -24.68 -80.47 14.17
 *   euler -1.70 0.018 -0.659
 *   intrinsic_k 7255.9688 0 1920 0 7255.9688 1080 0 0 1
 *   cam2world_extrinsic_rt 0.790... ...（16 个）
 *   dist_coeff 0.0193 0.0562 -0.0017 -0.0044 -0.00006
 */
export function parseCameraParams(text: string): CameraParams {
  const tokens = text.trim().split(/\s+/).filter(Boolean);

  if (!tokens.length) {
    throw new Error("机位参数为空");
  }

  const values = new Map<string, number[]>();

  for (let i = 0; i < tokens.length; ) {
    const key = tokens[i];
    const count = FIELD_COUNTS[key];

    if (count === undefined) {
      throw new Error(`未知机位字段: ${key}`);
    }
    if (i + 1 + count > tokens.length) {
      throw new Error(`机位字段 ${key} 数值数量不足，需要 ${count} 个`);
    }

    const nums: number[] = [];

    for (let j = 0; j < count; ++j) {
      const value = Number(tokens[i + 1 + j]);

      if (!Number.isFinite(value)) {
        throw new Error(`机位字段 ${key} 包含非法数值: ${tokens[i + 1 + j]}`);
      }
      nums.push(value);
    }

    values.set(key, nums);
    i += 1 + count;
  }

  const intrinsicK = values.get("intrinsic_k");
  const cam2worldExtrinsicRt = values.get("cam2world_extrinsic_rt");
  const distCoeff = values.get("dist_coeff");

  if (!intrinsicK || intrinsicK.length < 9) {
    throw new Error("机位参数缺少有效的 intrinsic_k");
  }
  if (!cam2worldExtrinsicRt || cam2worldExtrinsicRt.length < 16) {
    throw new Error("机位参数缺少有效的 cam2world_extrinsic_rt");
  }
  if (!distCoeff || distCoeff.length < 5) {
    throw new Error("机位参数缺少有效的 dist_coeff");
  }

  const imageSizeValues = values.get("image_size");
  const pos = values.get("pos");
  const euler = values.get("euler");
  const fov = values.get("fov");

  return {
    imageSize: imageSizeValues
      ? { width: imageSizeValues[0], height: imageSizeValues[1] }
      : DEFAULT_IMAGE_SIZE,
    fov: fov?.[0],
    pos: pos ? [pos[0], pos[1], pos[2]] : undefined,
    euler: euler ? [euler[0], euler[1], euler[2]] : undefined,
    intrinsicK: intrinsicK.slice(0, 9),
    cam2worldExtrinsicRt: cam2worldExtrinsicRt.slice(0, 16),
    distCoeff: distCoeff.slice(0, 5),
  };
}

function prepareCamera(camera: CameraParams | string): PreparedCamera {
  const parsed = typeof camera === "string" ? parseCameraParams(camera) : camera;
  const { intrinsicK: K, cam2worldExtrinsicRt: rt, distCoeff: dist } = parsed;

  if (K.length < 9 || rt.length < 16 || dist.length < 5) {
    throw new Error("机位参数长度不完整");
  }
  if (!Number.isFinite(K[0]) || K[0] === 0 || !Number.isFinite(K[4]) || K[4] === 0 || !Number.isFinite(K[8]) || K[8] === 0) {
    throw new Error("机位内参 intrinsic_k 无效");
  }

  return {
    K: K.slice(0, 9),
    R: [rt[0], rt[1], rt[2], rt[4], rt[5], rt[6], rt[8], rt[9], rt[10]],
    t: [rt[3], rt[7], rt[11]],
    dist: dist.slice(0, 5),
  };
}

/**
 * 将源机位上的像素点映射到目标机位。
 *
 * @param point 源机位像素坐标，需与源机位 intrinsic_k 使用同一像素坐标系（例如 3840x2160）
 * @param sourceCamera 源机位参数（文本或已解析对象）
 * @param targetCamera 目标机位参数（文本或已解析对象）
 * @param options 可选配置
 */
export function mapPointBetweenCameras(
  point: Point2D,
  sourceCamera: CameraParams | string,
  targetCamera: CameraParams | string,
  options: MapPointOptions = {},
): MappingResult {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return { ok: false, x: null, y: null, reason: "invalid_point" };
  }

  let srcCam: PreparedCamera;
  let dstCam: PreparedCamera;

  try {
    srcCam = prepareCamera(sourceCamera);
    dstCam = prepareCamera(targetCamera);
  } catch {
    return { ok: false, x: null, y: null, reason: "invalid_camera_params" };
  }

  const validateRoundTrip = options.validateRoundTrip ?? true;
  const upAxis = options.upAxis && options.upAxis !== "auto" ? options.upAxis : detectUpAxis(srcCam);
  const upIndex = AXIS_INDEX[upAxis];
  const ground = validateRoundTrip
    ? pixelToGroundChecked(point.x, point.y, srcCam, upIndex)
    : pixelToGroundDirect(point.x, point.y, srcCam, upIndex);

  if (!ground.ok) {
    return { ok: false, x: null, y: null, reason: ground.reason };
  }

  const projected = validateRoundTrip
    ? projectWorldToPixelChecked(ground.value, dstCam, upIndex)
    : projectWorldToPixelDirect(ground.value, dstCam);

  if (!projected.ok) {
    return { ok: false, x: null, y: null, reason: projected.reason };
  }

  return { ok: true, x: projected.value.x, y: projected.value.y };
}
