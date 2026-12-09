# 实人打卡（人脸活体 + GPS 电子围栏）

一套可私有部署的网页打卡系统。手机浏览器打开即用，无需安装 App。

核心原则：**前端只负责采集证据，是否通过由服务端判定**。随机题目、围栏距离、人脸比对、动作时长全部在服务器复核，前端改不了结果。

纯 Node.js，无数据库依赖，人脸模型内置在仓库里，**不联外网也能跑**。

---

## 快速开始（本地）

```bash
git clone <本仓库>
cd face-clockin
npm install          # 只装 express + compression
npm start
```

打开 <http://localhost:8099>，后台在 `/admin.html`，默认账号 `admin` / `admin123`（首次登录强制改密）。

> `config.json` 不存在时会自动生成，并打印一个 `adminToken`（接口调用用，不是登录密码）。
>
> 本地 `localhost` 属于安全上下文，摄像头和定位可以直接用；**换到服务器用 IP 或域名访问，必须配 HTTPS**，否则浏览器会拒绝授权。

---

## 一、能力

| 能力 | 实现方式 | 防的是什么 |
|---|---|---|
| 真人活体 | 服务端随机下发 3 个动作（张嘴必含，另两个从转头/点头中随机），顺序随机、限时完成 | 预录视频、录屏回放 |
| 防静态照片 | 画面微动能量 + 真实动作耗时下限 | 举着照片不动、截图 |
| 防平面照片 | 立体结构一致性（透视比例随脸距变化） | 打印照片、平板显示 |
| 防翻拍屏幕 | 摩尔纹周期性特征 + 过曝比例（风险提示） | 手机翻拍屏幕 |
| 防代打卡 | 人脸特征 1:1 比对（阈值 0.5），未填工号时 1:N 自动识人 | 同事帮你打 |
| 防异地打卡 | 实时 GPS 多点采样聚类 + 多打卡点电子围栏 + 精度门槛 + 采样一致性 + 瞬移检测 | 在家打卡 |
| 考勤规则 | 上班日可配置（默认周一至周四），非上班日不接受打卡与缺勤统计 | 休息日乱打卡 |
| 请假管理 | 员工自助提交、管理员审批，只计上班日 | 手工台账对不上 |
| 周期报表 | 日报 / 周报 / 月报考勤汇总 + 请假名单导出 | 月底手工统计 |
| 异常提醒 | 当月请假 + 缺勤合计达阈值即提示管理员 | 长期缺勤发现不及时 |
| 过程留证 | 关键帧缩略图存档，后台可查 | 事后追责与人工复核 |

---

## 二、Linux 服务器部署（推荐路径）

### 一条命令装好（含 Nginx + 免费 HTTPS）

先把项目传到服务器（本地 Windows 用 Git Bash 执行）：

```bash
bash deploy/push.sh root@你的服务器IP /opt/face-clockin
```

如果想同时配好域名和证书，直接带上参数：

```bash
# 先推送（会自动执行安装脚本）
bash deploy/push.sh root@1.2.3.4 /opt/face-clockin

# 再在服务器上配 Nginx + 证书
ssh root@1.2.3.4
cd /opt/face-clockin
DOMAIN=clock.example.com EMAIL=you@example.com bash deploy/install.sh
```

安装脚本会完成：检测/安装 Node 20 → 装依赖 → 建运行用户 `clockin` → 写 systemd 服务 → 启动 → 放行防火墙 → 配 Nginx → 申请 Let's Encrypt 证书并强制跳转 HTTPS。

> **域名要先解析到服务器 IP**，否则证书申请会失败。
> 腾讯云轻量服务器还需在控制台「防火墙」放行 80 / 443。

### 手动部署（不想用脚本）

```bash
# 1. 装 Node 20
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt install -y nodejs

# 2. 放代码、装依赖
mkdir -p /opt/face-clockin && cd /opt/face-clockin
# （上传本项目文件到这里）
npm install --omit=dev

# 3. 建目录与运行用户
mkdir -p data/shots certs
useradd --system --home /opt/face-clockin --shell /usr/sbin/nologin clockin
chown -R clockin:clockin /opt/face-clockin

# 4. 启动
sudo -u clockin node server.js
```

### 用 systemd 常驻

`deploy/install.sh` 已经自动写好 `/etc/systemd/system/face-clockin.service`，你也可以手动改：

```bash
systemctl status face-clockin     # 查看状态
systemctl restart face-clockin    # 重启
journalctl -u face-clockin -f     # 实时日志
```

### HTTPS 三种做法

摄像头与定位是浏览器强制的安全上下文，**非 HTTPS 的手机访问一律不可用**，这一步绕不过去。

| 做法 | 适用 | 说明 |
|---|---|---|
| **A. Nginx + Let's Encrypt** | 有域名（推荐） | `install.sh` 全自动，90 天自动续期 |
| **B. Nginx + 商业/免费证书** | 有域名 | 把证书路径填进 `deploy/nginx.conf.example`，放到 `/etc/nginx/conf.d/` |
| **C. 应用自带证书** | 只有 IP / 内网 | `node tools/make-cert.js 203.0.113.10`，证书放 `certs/`，重启即变 HTTPS |

方案 C 是自签名证书，手机首次访问会拦一下，**部分安卓浏览器会因此禁用摄像头**，只适合临时测试。

> 用了 Nginx 之后，记得把 `config.json` 的 `host` 改成 `"127.0.0.1"`，让 Node 只监听本机，避免有人绕过 TLS 直连 8099。`install.sh` 会自动改。

---

## 三、首次使用

### 1. 管理员登录
浏览器打开 `/admin.html`。

- 默认账号：**admin**
- 默认密码：**admin123**
- 首次登录会强制要求修改密码

管理员登录后可以：设置打卡地址、添加人员和照片、查看打卡记录、导出考勤表、增删其他管理员。

### 2. 设置打卡地址
「打卡地址」标签页 → 站在办公点，点「用当前位置填充」→ 填名称和半径（建议 `实际范围 + 40` 米）→ 保存。

**支持多个打卡地址**（总部、分部、仓库等），员工在任意一个范围内都能打卡，记录里会写明是在哪个点打的。

### 3. 添加人员与照片
「人员」标签页 → 右上角「+ 新增」→ 填工号、姓名、部门、手机号 → 选录入方式：

| 方式 | 说明 |
|---|---|
| **摄像头活体录入**（推荐） | 完成随机动作后自动提取人脸特征并抓取头像，确认是真人 |
| **上传照片** | 从本地选一张正脸照片，浏览器端自动提取特征。**不经过活体检测**，仅用于历史数据迁移，保存前必须勾选风险确认 |

录完可以在列表里看到头像、部门、录入方式标签；点「编辑」可改资料或重新采集人脸，点「删除」会同时清掉人脸和照片。

### 4. 员工打卡
员工打开首页 → 填工号（或留空自动识人）→ 开始打卡 → 做 3 个随机动作 → 完成。
当天首条记为「上班」，之后记为「下班」。

### 5. 增加管理员
「设置」标签页 → 管理员账号 → 填账号密码 → 添加。
每个管理员都能独立登录、各自改密码，不能删除自己当前登录的账号。

---

## 四、考勤规则、请假与导出

### 上班日
默认**周一至周四**需要打卡，周五到周日不需要。后台「设置 → 考勤规则」可以任意勾选星期，也可以关掉「非上班日不允许打卡」（关掉后周末能打卡，但周末不计入缺勤统计）。

非上班日打开打卡页会直接提示「今天是周六，休息日」，不会再启动摄像头。

### 请假
员工在打卡页点「申请请假」，填工号、姓名、起止日期和事由即可提交，**不需要登录**。管理员在「请假」标签页审批通过或驳回。

- 只统计上班日：请假区间里的周末不计入天数
- 同一天不能重复申请（被驳回的可以重新提交）
- 姓名必须与工号登记的一致，否则拒绝

### 导出
「记录」标签页选好周期和日期，可以导出两份表：

| 按钮 | 内容 |
|---|---|
| 导出考勤表 | 人员为行、上班日为列，格子里是打卡时间（如 `09:12-18:03`）或 `请假` / `缺勤`，末尾附出勤、请假、缺勤天数 |
| 导出请假名单 | 每条请假一行：工号、姓名、部门、类型、起止日期、天数、事由、审批状态 |

周期支持**日报 / 周报 / 月报**，周报按周一到周日，月报按自然月。请假名单还可以导出全部历史。

> 记录列表和导出**只包含成功的打卡**，失败记录不进入报表。数据仍保留在库里，接口加 `?all=1` 可以查到。

### 异常提醒
管理员登录后，如果**当月**有人「请假天数 + 缺勤天数」合计达到阈值（默认 3），页面顶部会出现红色提示，列出姓名和具体次数。

- 只统计已经过去的上班日，今天还没打卡不算缺勤
- 人员建档之前的日子不参与统计
- 阈值在「设置 → 考勤规则」里调整

---

## 五、目录结构

```
face-clockin/
├─ server.js              服务端：接口 + 判定 + HTTPS
├─ config.json            配置（端口、打卡地址、阈值）
├─ lib/
│  ├─ auth.js             管理员账号、密码哈希、登录会话
│  ├─ verify.js           活体与人脸判定规则
│  ├─ geo.js              多打卡点围栏与定位校验
│  └─ store.js            JSON 存储（原子写）
├─ data/                  运行时数据（不要提交到 git）
│  ├─ admins.json         管理员账号（scrypt 加盐哈希）
│  ├─ employees.json      人员资料与人脸特征（128 维向量）
│  ├─ records.json        打卡记录
│  ├─ leaves.json         请假申请与审批结果
│  ├─ photos/             人员头像
│  └─ shots/              打卡留证关键帧
├─ public/
│  ├─ index.html          打卡页
│  ├─ admin.html          管理后台
│  ├─ js/liveness.js      活体采集引擎
│  ├─ js/geo.js           实时定位采集
│  ├─ js/vendor/          人脸库（已内置，离线可用）
│  └─ js/models/          人脸模型（已内置，离线可用）
├─ deploy/
│  ├─ install.sh          Linux 一键部署
│  ├─ push.sh             从本地推送到服务器
│  ├─ nginx.conf.example  Nginx 反向代理模板
│  └─ face-clockin.service
├─ certs/                 HTTPS 证书（放 cert.pem / key.pem 自动启用）
├─ tools/make-cert.js     自签名证书生成
└─ test/e2e.js            判定链自测
```

---

## 六、配置项（config.json）

| 键 | 说明 | 默认 |
|---|---|---|
| `port` | 监听端口 | 8099 |
| `host` | 监听地址，Nginx 反代时改 `127.0.0.1` | 0.0.0.0 |
| `fences` | 打卡地址列表，每项 `{name, lat, lng, radius}`，由后台维护 | 空 |
| `workDays` | 需要打卡的星期，0=周日 … 6=周六 | `[1,2,3,4]` |
| `enforceWorkDays` | 是否禁止非上班日打卡 | true |
| `warnThreshold` | 请假 + 缺勤合计达到几次开始提醒 | 3 |
| `maxAccuracy` | 定位精度上限（米），超过则拒绝 | 80 |
| `requireGeo` | 是否强制校验定位 | true |
| `thresholds.matchDistance` | 人脸比对阈值，越小越严 | 0.58 |
| `thresholds.identifyDistance` | 1:N 自动识人阈值 | 0.52 |
| `thresholds.minMotion` | 微动能量下限 | 0.0025 |
| `thresholds.minSharpness` | 清晰度下限 | 12 |
| `thresholds.minDepthScore` | 立体结构下限 | 0.4 |
| `thresholds.maxScreenRisk` | 翻拍风险上限 | 0.8 |
| `thresholds.maxSpeedKmh` | 两次打卡间的最大合理速度 | 200 |

改完重启服务生效：`systemctl restart face-clockin`。

调参建议：先让 3~5 个人在真实工位正常打卡，看后台「校验明细」里的实测值，再定阈值。会议室等暗光环境要适当降低 `minSharpness`。

---

## 七、自测

```bash
npm test
```

会依次验证：合法打卡通过、静态照片被拒、异地打卡被拒、他人冒充被拒。**注意这会写入测试数据**，跑完在后台清一下或删掉 `data/records.json`。

---

## 八、安全边界（请务必读）

**能挡住**：举照片、放视频、翻拍屏幕、同事代打、在家打卡，以及随手改前端页面提交假结果（题目由服务端下发且一次性，改前端拿不到合法证据）。

**挡不住**：

1. **专业级伪造**。高精度 3D 面具、实时深度伪造换脸、针对性对抗样本，浏览器端算法无法可靠识别。
2. **越狱/root 手机的模拟定位**。GPS 坐标由操作系统提供，网页层面无法证明其真实性，只能靠多点采样聚类、采样一致性、瞬移、与历史位置一致性做启发式判断。

### 定位为什么有时候偏几百米

手机在室内 GPS 信号弱时会退回 WiFi/基站定位，位置可能偏几百米，但上报的 `accuracy` 却常常是假的（例如偏了 800 米却报 ±1 米）。如果只按 `accuracy` 挑样本，反而会选中漂移点。

采集器因此不直接信 `accuracy`，而是**多点采样后做空间聚类**：把彼此接近的样本归为一簇，取样本最多且离打卡点最近的一簇加权平均。服务端再校验提交坐标是否落在上报的采样点附近，防止伪造。若整组样本都漂到同一处（例如整栋楼用同一个 WiFi 出口），仍会判定为不在围栏内——这是正确行为，请到窗边或室外重试。
3. **有服务器权限的人**。能改代码的人当然也能改判定逻辑。
4. **管理员误用照片建档**。上传照片录入不经过活体，如果管理员把 A 的照片挂到 B 的工号下，A 就能冒用 B 的身份打卡。这类记录在列表里标有「照片建档」标签，建议只在迁移历史数据时使用，日常新增一律走摄像头活体录入。

如果打卡结果涉及工资、考勤仲裁等利害关系，建议升级为**云端实人认证**：

- 腾讯云「人脸核身」（活体检测 + 公安库比对）
- 阿里云「实人认证」
- 百度智能云「人脸实名认证」

这类服务在服务端做活体判定并出具带时间戳的认证凭证，具备举证效力。接入方式：把 `lib/verify.js` 的活体判定段替换成调用云 API，前端流程不用动。

**合规提醒**：人脸属于敏感个人信息，需取得员工单独同意、告知用途与保存期限，并做到最小必要。`data/employees.json` 建议做磁盘加密并限制访问权限。

---

## 九、接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/config` | 打卡页所需配置（含打卡点列表） |
| POST | `/api/challenge` | 下发一次性随机动作题目 |
| POST | `/api/geo/check` | 定位预检（仅提示） |
| POST | `/api/punch` | 打卡，返回逐项校验结果 |
| POST | `/api/login` | 管理员登录 |
| POST | `/api/logout` | 退出登录 |
| GET | `/api/me` | 当前登录信息 |
| POST | `/api/admin/password` | 修改自己的密码 |
| GET/POST | `/api/admins` | 管理员列表 / 新增 |
| DELETE | `/api/admins/:id` | 删除管理员 |
| GET | `/api/employees` | 人员列表（支持 `?kw=` 搜索） |
| POST | `/api/enroll` | 录入人脸（摄像头活体 或 上传照片） |
| PUT | `/api/employees/:empNo` | 修改资料（不动人脸） |
| DELETE | `/api/employees/:empNo` | 删除人员 |
| GET/POST | `/api/admin/fences` | 打卡地址列表 / 新增或修改 |
| DELETE | `/api/admin/fences/:id` | 删除打卡地址 |
| GET | `/api/records` | 打卡记录 |
| DELETE | `/api/records` | 清空记录（清理测试数据） |
| GET | `/api/records.csv` | 导出 CSV |
| GET/POST | `/api/admin/config` | 读写单位名、定位策略、上班日、阈值 |
| POST | `/api/leaves` | 员工提交请假（公开接口） |
| GET | `/api/leaves` | 请假列表，可按状态过滤 |
| POST | `/api/leaves/:id/review` | 审批通过 / 驳回 |
| DELETE | `/api/leaves/:id` | 删除请假申请 |
| GET | `/api/admin/alerts` | 当月请假 + 缺勤提醒 |
| GET | `/api/export/attendance` | 考勤导出，`?period=day/week/month` |
| GET | `/api/export/leaves` | 请假名单导出，`?period=day/week/month/all` |

管理接口用 `Authorization: Bearer <登录令牌>` 鉴权。
`config.json` 里的 `adminToken` 仍可用于脚本/接口调用（请求头 `x-admin-token`），它不是登录密码。
图片通过 `/photos/xxx?token=<令牌>` 与 `/shots/xxx?token=<令牌>` 访问，同样需要鉴权。

---

## 十、技术栈与致谢

- 服务端：Node.js 18+ / Express 4 / compression
- 前端：原生 JS，无框架、无构建步骤
- 人脸：face-api.js 0.22.2（TinyFaceDetector + 68 点关键点 + 128 维特征），模型文件已内置在 `public/js/models`
- 存储：JSON 文件原子写（`lib/store.js`），无需数据库；数据量大时可替换为 MySQL/PostgreSQL

## 十一、开源协议

MIT，见 [LICENSE](LICENSE)。

采集人脸属于敏感个人信息，使用前请确认已取得被采集人的单独同意，并告知用途与保存期限。
