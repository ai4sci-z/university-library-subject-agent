#!/usr/bin/env bash

# 只判断 image-only rollback 是否还能安全执行；不读取环境、不调用 Docker，便于
# 用确定性测试覆盖构建失败、备份失败、no-op、半迁移和完整迁移五条路径。
rollback_database_is_unchanged() {
  local snapshot_count="$1" current_count="$2" migration_window_entered="$3" pending_migrations="$4" preexisting_partial="$5"
  [ "$preexisting_partial" -eq 0 ] || return 1
  if [ "$migration_window_entered" -eq 0 ]; then
    return 0
  fi
  [ -n "$snapshot_count" ] \
    && [ "$current_count" = "$snapshot_count" ] \
    && [ "$pending_migrations" -eq 0 ]
}

# 迁移计划不能只比数量；数据库账本必须是源码有序 SHA-256 列表的完整前缀。
# 输出 NOOP/PENDING，任何回退、改写或读取不完整均非零返回。
classify_migration_plan() {
  local source_count="$1" ledger_count="$2" source_hashes="$3" applied_hashes="$4" expected_prefix
  case "$source_count:$ledger_count" in
    *[!0-9:]*|:*|*:) return 1 ;;
  esac
  [ "$source_count" -ge "$ledger_count" ] || return 1
  if [ "$ledger_count" -gt 0 ]; then
    expected_prefix="$(printf '%s\n' "$source_hashes" | head -n "$ledger_count")"
    [ -n "$applied_hashes" ] && [ "$applied_hashes" = "$expected_prefix" ] || return 1
  elif [ -n "$applied_hashes" ]; then
    return 1
  fi
  if [ "$source_count" -gt "$ledger_count" ]; then
    printf 'PENDING'
  else
    printf 'NOOP'
  fi
}

# 发布调用方必须把“本次传输源码的提交”显式传给部署脚本，并与注入运行容器的
# 评测身份完全一致。不能用远端旧 .git 或上一次成功发布状态作为隐式兜底。
release_source_commit_is_bound() {
  local deploy_source_commit="$1" runtime_source_commit="$2"
  [[ "$deploy_source_commit" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$runtime_source_commit" =~ ^[0-9a-f]{40}$ ]] || return 1
  [ "$deploy_source_commit" = "$runtime_source_commit" ]
}

# backend 与 eval-worker 的评测三元身份必须分别绑定同一个最终发布真值；声明的
# 镜像摘要还必须等于两个容器各自实际运行的不可变 Image ID。
release_runtime_identity_is_bound() {
  local expected_source_commit="$1" expected_migration_head="$2" expected_image_id="$3"
  local backend_source_commit="$4" backend_migration_head="$5" backend_declared_image_id="$6" backend_actual_image_id="$7"
  local eval_source_commit="$8" eval_migration_head="$9" eval_declared_image_id="${10}" eval_actual_image_id="${11}"
  [[ "$expected_source_commit" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$expected_migration_head" =~ ^[0-9]{4}_[A-Za-z0-9_]+$ ]] || return 1
  [[ "$expected_image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  [ "$backend_source_commit" = "$expected_source_commit" ] \
    && [ "$eval_source_commit" = "$expected_source_commit" ] \
    && [ "$backend_migration_head" = "$expected_migration_head" ] \
    && [ "$eval_migration_head" = "$expected_migration_head" ] \
    && [ "$backend_declared_image_id" = "$expected_image_id" ] \
    && [ "$eval_declared_image_id" = "$expected_image_id" ] \
    && [ "$backend_actual_image_id" = "$expected_image_id" ] \
    && [ "$eval_actual_image_id" = "$expected_image_id" ]
}

# 即使迁移为 no-op，也必须先停旧 eval-worker；否则新 backend 可创建 S6 batch
# 时，旧 worker 会在镜像切换窗口 claim 新任务。PENDING 迁移还要同时停旧 backend。
release_writer_quiesce_scope() {
  case "$1" in
    NOOP) printf 'eval-worker' ;;
    PENDING) printf 'eval-worker backend' ;;
    *) return 1 ;;
  esac
}

# 首次产品 batch 在新应用暴露后落账，说明部署前 backend/eval-worker 不再具备
# 安全解释新任务的能力。整体验收尚未通过时也不能只恢复旧 frontend 并继续公开
# 未验收的新 backend/workers；计数读取异常、倒退、首次写入或 schema 变化一律
# fail-closed。后续版本部署前已存在 batch，则旧镜像已经属于产品 batch 时代，
# 可继续沿用既有完整镜像回滚规则。
classify_application_rollback_scope() {
  local database_unchanged="$1" new_application_started="$2" snapshot_count="$3" current_count="$4"
  case "$database_unchanged:$new_application_started" in
    0:0|0:1) printf 'FAIL_CLOSED'; return 0 ;;
    1:0) printf 'FULL'; return 0 ;;
    1:1) ;;
    *) return 1 ;;
  esac
  case "$snapshot_count:$current_count" in
    *[!0-9:]*|:*|*:) printf 'FAIL_CLOSED'; return 0 ;;
  esac
  if [ "$current_count" -lt "$snapshot_count" ]; then
    printf 'FAIL_CLOSED'
  elif [ "$snapshot_count" -eq 0 ] && [ "$current_count" -gt 0 ]; then
    printf 'FAIL_CLOSED'
  else
    printf 'FULL'
  fi
}

# fd 9 由调用脚本持有到进程退出，因此锁覆盖构建、备份、迁移、验收和回滚全程。
acquire_release_lock() {
  local lock_file="$1"
  mkdir -p "$(dirname "$lock_file")"
  exec 9>"$lock_file"
  flock -n 9
}
