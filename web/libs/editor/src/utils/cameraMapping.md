# cameraMapping.ts 使用文档

## 1. 模块简介

[cameraMapping.ts](./cameraMapping.ts) 是一个无第三方依赖的 TypeScript 模块，用于把**当前机位图片上的一个地面像素点**映射到**另一个机位图片上的像素坐标**。

模块内部流程：

```text
源像素
  -> 内参 + 去畸变反解 -> 归一化相机射线
  -> 与地面平面求交 -> 世界坐标
  -> 目标机位外参变换 + 重投影 + 畸变
  -> 目标机位像素
```

映射逻辑与现有 `lbk_track_player.js` 保持一致，支持常见的 Y 轴向上和 Z 轴向上两套世界坐标系。

## 2. 导出内容

| 导出 | 说明 |
| --- | --- |
| `parseCameraParams(text)` | 解析机位参数文本为 `CameraParams` 对象 |
| `mapPointBetweenCameras(point, sourceCamera, targetCamera, options?)` | 计算源机位点映射到目标机位的像素坐标 |
| `CameraParams` | 机位参数类型 |
| `Point2D` | 二维点类型 `{ x, y }` |
| `MappingResult` | 映射结果类型 |
| `MapPointOptions` | 映射可选配置 |
| `MappingFailureReason` | 映射失败原因枚举 |
| `ImageSize` / `Vec3` / `UpAxis` | 辅助类型 |

## 3. 机位参数格式

机位参数可以是一个多行字符串，也可以将所有字段拼成一行，字段顺序任意：

```text
image_size 3840 2160
fov 0.2955163871
pos -24.68747998 -80.47651565 14.1775339
euler -1.702449889 0.01840726716 -0.6596562983
intrinsic_k 7255.9688 0 1920 0 7255.9688 1080 0 0 1
cam2world_extrinsic_rt 0.7900690467 -0.09486917986 0.6056325125 -24.68747998 -0.6127414726 -0.09255020707 0.7848454287 -80.47651565 -0.0184062277 -0.9911782372 -0.1312513348 14.1775339 0 0 0 1
dist_coeff 0.019397797 0.05628707 -0.0017460324 -0.004448689 -6.0185135e-05
```

字段说明：

| 字段 | 数量 | 是否必填 | 说明 |
| --- | ---: | --- | --- |
| `image_size` | 2 | 否 | 图片宽高，缺省为 `3840 2160` |
| `fov` | 1 | 否 | 视场角信息，仅解析保存，不参与当前计算 |
| `pos` | 3 | 否 | 相机位置信息，仅解析保存，不参与当前计算 |
| `euler` | 3 | 否 | 相机欧拉角信息，仅解析保存，不参与当前计算 |
| `intrinsic_k` | 9 | 是 | 3×3 内参矩阵，行优先 |
| `cam2world_extrinsic_rt` | 16 | 是 | 4×4 相机到世界外参矩阵，行优先，包含旋转和平移 |
| `dist_coeff` | 5 | 是 | 畸变系数 `k1 k2 p1 p2 k3` |

实际计算使用的是 `intrinsic_k`、`cam2world_extrinsic_rt`、`dist_coeff` 三个字段；`fov`、`pos`、`euler` 会被保留在解析结果中，便于业务读取。

## 4. 快速开始

### 4.1 传入参数字符串

```ts
import { mapPointBetweenCameras } from "./utils/cameraMapping";

const sourceCameraParams = `
image_size 3840 2160
fov 0.2955163871
pos -24.68747998 -80.47651565 14.1775339
euler -1.702449889 0.01840726716 -0.6596562983
intrinsic_k 7255.9688 0 1920 0 7255.9688 1080 0 0 1
cam2world_extrinsic_rt 0.7900690467 -0.09486917986 0.6056325125 -24.68747998 -0.6127414726 -0.09255020707 0.7848454287 -80.47651565 -0.0184062277 -0.9911782372 -0.1312513348 14.1775339 0 0 0 1
dist_coeff 0.019397797 0.05628707 -0.0017460324 -0.004448689 -6.0185135e-05
`;

const targetCameraParams = `...目标机位参数...`;

const result = mapPointBetweenCameras(
  { x: 1920, y: 1500 }, // 当前机位图片上的像素点
  sourceCameraParams,
  targetCameraParams,
);

if (result.ok) {
  console.log("目标机位坐标:", result.x, result.y);
} else {
  console.log("映射失败:", result.reason);
}
```

### 4.2 先解析参数再映射

同一个机位需要多次映射时，建议先解析参数，避免重复解析：

```ts
import { mapPointBetweenCameras, parseCameraParams } from "./utils/cameraMapping";

const sourceCamera = parseCameraParams(sourceCameraParams);
const targetCamera = parseCameraParams(targetCameraParams);

const result = mapPointBetweenCameras(
  { x: 1920, y: 1500 },
  sourceCamera,
  targetCamera,
);
```

### 4.3 从 Label Studio 百分比坐标转换

Label Studio 区域框的 `bboxCoords` 通常是 `0..100` 的百分比坐标。以“框底部中心点”（例如球员脚底）为地面点为例：

```ts
const bbox = region.bboxCoords; // { left, top, right, bottom }

const point = {
  x: ((bbox.left + bbox.right) / 2 / 100) * 3840,
  y: (bbox.bottom / 100) * 2160,
};

const result = mapPointBetweenCameras(point, sourceCameraParams, targetCameraParams);
```

如果机位参数中的 `image_size` 不是 `3840 2160`，把上面公式中的宽高替换为目标 `image_size` 即可。注意点的像素坐标系需要与 `intrinsic_k` 一致。

## 5. API 说明

### 5.1 `parseCameraParams(text: string): CameraParams`

解析机位参数文本。

- 支持多行或单行拼接，字段顺序任意。
- 未知字段、数值数量不足、非数字值会抛出 `Error`。
- 缺少 `intrinsic_k`、`cam2world_extrinsic_rt`、`dist_coeff` 时会抛出 `Error`。
- 未提供 `image_size` 时使用默认值 `{ width: 3840, height: 2160 }`。

返回值结构：

```ts
interface CameraParams {
  imageSize: { width: number; height: number };
  fov?: number;
  pos?: [number, number, number];
  euler?: [number, number, number];
  intrinsicK: number[];             // 9 个
  cam2worldExtrinsicRt: number[];   // 16 个
  distCoeff: number[];              // 5 个
}
```

### 5.2 `mapPointBetweenCameras(...)`

```ts
function mapPointBetweenCameras(
  point: Point2D,
  sourceCamera: CameraParams | string,
  targetCamera: CameraParams | string,
  options?: MapPointOptions,
): MappingResult;
```

参数：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `point` | `{ x: number; y: number }` | 源机位图片上的像素坐标，坐标系需与源机位 `intrinsic_k` 一致 |
| `sourceCamera` | `CameraParams \| string` | 源机位参数 |
| `targetCamera` | `CameraParams \| string` | 目标机位参数 |
| `options` | `MapPointOptions` | 可选配置 |

`MapPointOptions`：

```ts
interface MapPointOptions {
  /** 是否执行往返误差校验，默认 true */
  validateRoundTrip?: boolean;
  /** 世界坐标高度轴，默认 "auto"，可选 "x" | "y" | "z" */
  upAxis?: "x" | "y" | "z" | "auto";
}
```

默认使用 `upAxis: "auto"`，根据源机位姿态自动判断高度轴。你提供的示例参数中高度信息位于 `pos` 的第三维，属于 Z 轴向上的坐标系，模块会自动识别为 `"z"`。如果业务明确知道坐标系，建议显式传入，例如：

```ts
const result = mapPointBetweenCameras(point, source, target, { upAxis: "z" });
```

关闭往返校验（仅当确认输入数据可靠时使用）：

```ts
const result = mapPointBetweenCameras(point, source, target, { validateRoundTrip: false });
```

返回值：

```ts
interface MappingResult {
  ok: boolean;
  x: number | null;
  y: number | null;
  reason?: MappingFailureReason;
}
```

成功：

```ts
{ ok: true, x: 1823.45, y: 1024.67 }
```

失败：

```ts
{ ok: false, x: null, y: null, reason: "ray_not_towards_ground" }
```

### 5.3 失败原因 `MappingFailureReason`

| reason | 含义 |
| --- | --- |
| `invalid_point` | 输入点坐标不是有效数字 |
| `invalid_camera_params` | 机位参数不完整、无法解析或内参无效 |
| `ray_not_towards_ground` | 源点射线不朝向地面，例如位于地平线以上或与地面平行 |
| `intersection_behind_camera` | 射线与地面交点在相机后方 |
| `target_behind_camera` | 目标机位投影时深度为零或无效 |
| `roundtrip_failed` | 源->地面->源，或世界->目标->地面->世界往返误差超过阈值 |

## 6. 坐标与精度说明

1. **地面假设**：输入点被视为位于球场地面平面上（高度轴坐标为 `0`）。常见场景是取球员检测框底部中心点作为脚底地面点。
2. **像素坐标系**：`point` 和返回值均为标定像素坐标，通常对应 `3840×2160`。如果输入数据是其他分辨率，需要与 `intrinsic_k` 保持同一尺度，或者先换算到标定分辨率。
3. **自动高度轴**：
   - 世界高度轴由源机位旋转矩阵判断，兼容 Y 向上和 Z 向上。
   - 目标机位与源机位需要处于同一世界坐标系下。
4. **往返校验**：
   - 默认开启，误差平方阈值为 `1e-4`。
   - 可过滤不合理的射线或参数异常，提高结果可靠性。
5. **畸变模型**：采用 `k1 k2 p1 p2 k3` 五参数径向+切向畸变模型；源像素去畸变使用 50 次定点迭代反解。
6. **目标点范围**：映射结果只保证几何投影成立，不强制限制在目标机位的 `image_size` 范围内；如果业务需要“是否落在目标画面内”，请用返回坐标与目标 `image_size` 自行判断。
