<!--
@file docs/feishu-people.md
@purpose Configure and test the Feishu Base member approval and Pages publishing flow.
@maintain Keep this field contract aligned with scripts/sync-feishu-people.mjs.
-->
# 飞书成员审核与网站发布

同学从微信群打开填写链接。维护者在飞书多维表格里审核答卷。只有同时满足 `Review Status = Approved` 和明确同意公开的记录会编入网站。初次联调请填写一条专用测试记录。

## 1. 建表与问卷

在飞书 **云文档 → 新建 → 问卷** 创建空白问卷。下面是同步脚本读取的多维表格列名，大小写与空格需一致。可以先按英文列名建题，再在题目描述里补中文提示。

| 数据表列名 | 字段类型和内容 |
| --- | --- |
| `Given Name` | 文本，名，必填 |
| `Family Name` | 文本，姓，必填 |
| `Category` | 单选，必填。选项为 `Faculty`、`PhD Student`、`Master's Student`、`Undergraduate Student`、`Visiting Student` |
| `Role or Joined Year` | 文本，必填。学生填四位入组年份，Faculty 填英文职称 |
| `Research Interests` | 文本，必填。填写英文研究方向 |
| `Affiliation` | 文本，必填。所属单位；访问学生可填派出院校 |
| `Website` | 超链接或文本，选填。完整的 HTTP 或 HTTPS 地址 |
| `Biography` | 文本，选填。英文纯文本，最多 2,000 字符 |
| `Photo` | 附件，必填。一张 JPG、PNG 或 WebP，最多 5 MiB |
| `Consent to Publish` | 必填单选，选项为「同意公开」和「不同意公开」。已有表格也支持以复选框勾选表示同意 |
| `Review Status` | 单选。选项为 `Pending`、`Approved`、`Rejected`。仅在多维表格中添加该列，维护者填写 |

发布前将填答范围设为 **任何人都可以填写**，关闭 **填写需登录验证**，关闭填写者修改已提交答卷的选项。只把问卷的填写链接发到群里，将多维表格的编辑权限留给维护者。建议用没有登录飞书的手机试填一次，包括附件题。

已有成员目前在仓库中按原方式维护。飞书入口用于新增成员。同一人资料更新时，维护者编辑原答卷行，避免提交第二条同名记录。修改公开资料前可先将状态设回 `Pending`。撤销批准或删除记录后，下次成功发布会将该成员从网站移除。

## 2. 给 GitHub Actions 开通只读访问

1. 用有权限的实验室账号在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，记下 **App ID** 和 **App Secret**。
2. 在应用的 **权限管理** 中开通两项应用身份权限：「根据条件搜索记录」`base:record:retrieve`，以及「下载云文档中的图片和附件」`docs:document.media:download`。创建并发布应用版本，按组织要求完成审批。头像由[下载素材接口](https://open.feishu.cn/document/server-docs/docs/drive-v1/media/download)读取。
3. 打开答卷所在多维表格，通过 **更多 → 添加文档应用** 加入该应用并授权读取。若表格启用了高级权限，请确认应用能读审核列、公开确认列和需要同步的公开字段。有头像时应用还需能下载该附件。
4. 在浏览器中打开答卷的**数据表视图**，从 `.../base/<Base Token>?table=<Table ID>&view=...` 取出 Base Token 与 Table ID。若表格嵌在知识库里，从打开的多维表格直接链接取 Base Token。
5. 在 GitHub 仓库 **Settings → Secrets and variables → Actions** 设置下表。首次预览可以先不设置 `FEISHU_SYNC_ENABLED`。

| 类型 | 名称 | 值 |
| --- | --- | --- |
| Secret | `FEISHU_APP_ID` | 飞书自建应用的 App ID |
| Secret | `FEISHU_APP_SECRET` | 飞书自建应用的 App Secret |
| Variable | `FEISHU_BASE_TOKEN` | Base Token |
| Variable | `FEISHU_TABLE_ID` | 记录所在数据表 ID，通常以 `tbl` 开头 |
| Variable | `FEISHU_SYNC_ENABLED` | 预览通过后设置为 `true`，启用定期发布 |

授权步骤见[飞书文档应用示例](https://www.feishu.cn/content/137710114294)和[飞书查询记录接口](https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/search)。

## 3. 先测试，再开启正式发布

### 本地测试

在仓库根目录的 `.env` 中填入上述前四项，运行以下命令。项目已忽略 `.env` 及脚本生成的成员、头像文件。

```sh
npm ci
npm run sync:feishu
npm run verify
npm run preview
```

打开终端给出的地址并访问 `/people/`。将一条已同意公开的测试记录改成 `Approved`，检查名字、分类与头像。将状态改回 `Pending` 后重新执行同步和检查，应从构建产物里消失。每次拉取都会重新生成快照。站内个人资料页路径可在 `npm run build` 的路由输出中找到。

### GitHub Actions 预览

代码进入 `main` 后，在 **Actions → Verify and deploy website → Run workflow** 中选择 `main`，勾选 **Preview only**。运行记录标题为 **Preview Feishu changes**。运行结束后下载 `feishu-site-preview`，解压并从解压目录启动静态服务器。

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

访问 `http://127.0.0.1:8000/people/`。预览模式构建和校验网站，正式站点继续使用上一版。

### 正式发布

确认预览后，将 GitHub 变量 `FEISHU_SYNC_ENABLED` 设为 `true`。工作流每天北京时间 02:17 触发。审批通过或撤销后也可手动运行工作流，保持 **Preview only** 未勾选。运行记录标题为 **Publish RISE website**，等 `deploy` 成功后刷新官网。普通 `main` 更新在启用后同样会读取飞书。GitHub 调度可能延迟，公开仓库长期无活动也可能停用计划任务。 [GitHub Actions 调度说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

网站使用构建时快照，访客无需连飞书。仓库中的手写成员资料继续保留，Git 内不保存答卷、头像快照或凭证。遇到飞书 API 权限错误、无效字段或附件下载失败时，构建会报错，线上保留上一次成功部署。根据 Actions 日志中的错误检查权限、列名或对应记录。关掉 `FEISHU_SYNC_ENABLED` 后，下一次常规构建只使用仓库里的成员资料。

People 名单和个人页在打开或返回时会重新获取已发布的页面。撤下成员后，若浏览器还保留旧个人页，检查到该地址已不存在就会回到 People 名单。名单更新以 GitHub Pages 的新版本已经可访问为准。
