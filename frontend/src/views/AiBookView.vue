<template>
  <div class="ai-book-view">
    <div v-if="loading" class="ai-loading">
      <div class="loading-spinner"></div>
      <span>加载中...</span>
    </div>

    <div v-else-if="book && memory" class="ai-shell">
      <div class="header-fold" :class="{ collapsed: isHeaderCollapsed }">
      <header class="ai-header">
        <div class="title-stack">
          <div class="title-row">
            <button class="back-btn" @click="goBack">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="m15 18-6-6 6-6" />
              </svg>
              返回
            </button>
            <h1>{{ book.name }}</h1>
          </div>
          <p>{{ book.author || '未知作者' }} · {{ progressText }}</p>
        </div>

        <div class="header-actions">
          <label class="enable-switch" title="在当前阅读页面内自动更新">
            <input type="checkbox" :checked="memory.enabled" :disabled="aiStore.isUpdating" @change="toggleEnabled" />
            <span></span>
            自动更新
          </label>
          <button
            class="secondary-btn follow-btn"
            :class="{ active: isFollowActive }"
            :disabled="bgActionBusy || (aiStore.isUpdating && !isFollowActive)"
            title="开启后由 NAS 后台服务持续跟踪阅读进度更新 AI 资料，关闭或刷新浏览器都不受影响"
            @click="toggleFollowMode"
          >
            {{ isFollowActive ? '后台跟随中' : '后台跟随' }}
          </button>
          <button
            v-if="aiStore.isUpdating || isBgTaskActiveForBook"
            class="primary-btn stop-update-btn"
            :disabled="aiStore.isStopping || (bgActionBusy && !aiStore.isUpdating)"
            @click="stopUpdate"
          >
            {{ aiStore.isStopping || bgBookTask?.status === 'stopping' ? '正在停止...' : isBgTaskActiveForBook && !aiStore.isUpdating ? '停止后台更新' : '停止更新' }}
          </button>
          <button
            v-else
            class="primary-btn"
            :disabled="aiStore.isBusy"
            title="由 NAS 后台服务更新到当前阅读进度，关闭浏览器也会继续"
            @click="updateToCurrent"
          >
            {{ aiStore.phase === 'map' ? '地图绘制中...' : aiStore.phase === 'saving' ? '保存中...' : '后台更新到当前进度' }}
          </button>
        </div>
      </header>

      <div v-if="statusNotice" class="status-strip" :class="{ error: statusNotice.isError, background: statusNotice.background }">
        <div class="status-main">
          <strong>{{ statusNotice.label }}</strong>
          <p>{{ statusNotice.summary }}</p>
        </div>
        <details v-if="statusNotice.detail" class="status-detail">
          <summary>查看详情</summary>
          <pre>{{ statusNotice.detail }}</pre>
        </details>
      </div>
      </div>

      <button
        v-if="isHeaderCollapsed"
        type="button"
        class="mobile-compact-bar"
        title="展开顶部信息"
        @click="expandHeader"
      >
        <span class="compact-dot" :class="{ active: isBgTaskActiveForBook }"></span>
        <span class="compact-title">{{ book.name }}</span>
        <span class="compact-state">{{ isFollowActive ? '跟随中' : '已折叠' }}</span>
        <span class="compact-expand">展开</span>
      </button>

      <nav class="tabs">
        <button v-for="tab in tabs" :key="tab.key" :class="{ active: activeTab === tab.key }" @click="activeTab = tab.key">
          {{ tab.label }}
        </button>
      </nav>

      <main ref="aiContentRef" class="ai-content" @scroll.passive="onContentScroll">
        <section v-if="activeTab === 'overview'" class="overview-grid">
          <div class="overview-main">
            <h2>总览</h2>
            <section class="overview-section">
              <h3>剧情摘要</h3>
              <p class="summary">{{ memory.summary || '暂无资料' }}</p>
            </section>
            <section class="overview-section">
              <h3>世界观资料</h3>
              <div class="worldview-groups">
                <section v-for="group in worldviewGroups" :key="group.category" class="worldview-group">
                  <div class="group-head">
                    <button class="group-toggle" @click="toggleWorldviewGroup(group.category)">
                      <span>{{ group.collapsed ? '+' : '-' }}</span>
                      <h3>{{ group.category }}</h3>
                    </button>
                    <span>{{ group.items.length }}</span>
                  </div>
                  <div v-if="!group.collapsed" class="group-items">
                    <article v-for="note in group.items" :key="`${group.category}-${note.title}`" class="note-item">
                      <div class="item-title">
                        <h4>{{ note.title }}</h4>
                        <span v-if="note.confidence">{{ note.confidence }}</span>
                      </div>
                      <p>{{ note.content }}</p>
                    </article>
                  </div>
                </section>
              </div>
              <EmptyState v-if="!worldviewGroups.length" text="暂无世界观资料" />
            </section>
          </div>

          <aside class="overview-side">
            <div class="metric">
              <span>角色</span>
              <strong>{{ importantCharacters.length }}</strong>
            </div>
            <div class="metric">
              <span>关系</span>
              <strong>{{ displayRelationships.length }}</strong>
            </div>
            <div class="metric">
              <span>地点</span>
              <strong>{{ displayLocations.length }}</strong>
            </div>
            <div class="metric">
              <span>最近章节</span>
              <strong>{{ memory.processedChapterIndex != null ? memory.processedChapterIndex + 1 : '-' }}</strong>
            </div>
          </aside>
        </section>

        <section v-else-if="activeTab === 'characters'" class="list-panel">
          <div class="panel-toolbar">
            <label class="search-field">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input v-model="characterSearch" placeholder="搜索角色、别名、势力、位置" />
            </label>
            <span class="result-count">{{ filteredCharacters.length }} / {{ importantCharacters.length }}</span>
          </div>
          <article v-for="character in filteredCharacters" :key="character.name" class="list-item">
            <div class="item-title">
              <h3>{{ character.name }}</h3>
              <span v-if="character.faction">{{ character.faction }}</span>
            </div>
            <p>{{ character.status || character.description || '暂无状态' }}</p>
            <div class="meta-line">
              <span v-if="character.location">位置：{{ character.location }}</span>
              <span v-if="character.lastSeenChapter">最近：{{ character.lastSeenChapter }}</span>
              <span v-if="character.aliases?.length">别名：{{ character.aliases.join('、') }}</span>
            </div>
          </article>
          <EmptyState v-if="!filteredCharacters.length" :text="importantCharacters.length ? '没有匹配的角色' : '暂无重要角色资料'" />
        </section>

        <section v-else-if="activeTab === 'relationships'" class="relation-grid">
          <article v-for="relationship in displayRelationships" :key="`${relationship.source}-${relationship.target}-${relationship.relation}`" class="relation-item">
            <div class="relation-head">
              <strong>{{ relationship.source }}</strong>
              <span>{{ relationship.relation }}</span>
              <strong>{{ relationship.target }}</strong>
            </div>
            <p>{{ relationship.description || relationship.status || '暂无说明' }}</p>
          </article>
          <EmptyState v-if="!displayRelationships.length" text="暂无重要人物关系" />
        </section>

        <section v-else-if="activeTab === 'map'" class="map-panel">
          <div class="map-toolbar">
            <div class="map-title">
              <h2>世界地图</h2>
              <p>{{ memory.map?.updatedAt ? formatTime(memory.map.updatedAt) : '未生成' }}</p>
            </div>
            <button class="secondary-btn" :disabled="aiStore.isBusy" @click="redrawMap">
              {{ aiStore.phase === 'map' ? '绘制中...' : '重绘地图' }}
            </button>
          </div>

          <div class="map-frame">
            <img v-if="memory.map?.imageUrl" :src="memory.map.imageUrl" alt="世界地图" />
            <div v-else-if="relationshipGraph.nodes.length" class="graph-fallback">
              <div class="graph-canvas">
                <div class="graph-legend">
                  <span class="legend-location">地点</span>
                  <span class="legend-character">角色</span>
                </div>
                <svg :viewBox="`0 0 ${graphLayout.width} ${graphLayout.height}`" role="img" aria-label="人物关系图">
                  <defs>
                    <marker id="graph-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                      <path d="M 0 0 L 10 5 L 0 10 z" />
                    </marker>
                  </defs>
                  <g class="graph-links">
                    <g
                      v-for="link in graphLayout.links"
                      :key="`${link.source}-${link.target}-${link.label}`"
                      class="graph-link"
                      :class="{ highlighted: link.highlighted, dimmed: link.dimmed, located: link.label === '位于' }"
                    >
                      <path :d="link.path" />
                      <g v-if="link.showLabel" class="graph-link-label">
                        <rect
                          :x="link.labelX - graphLabelWidth(link.label) / 2"
                          :y="link.labelY - 13"
                          :width="graphLabelWidth(link.label)"
                          height="22"
                          rx="11"
                        />
                        <text :x="link.labelX" :y="link.labelY + 3">{{ link.label }}</text>
                      </g>
                    </g>
                  </g>
                  <g
                    v-for="node in graphLayout.nodes"
                    :key="node.id"
                    class="graph-node"
                    :class="{
                      active: selectedGraphNode?.id === node.id,
                      location: node.kind === 'location',
                      dimmed: node.dimmed,
                      connected: node.connectedToSelected,
                    }"
                    @click="selectGraphNode(node.id)"
                  >
                    <foreignObject :x="node.x" :y="node.y" :width="node.width" :height="node.height">
                      <div xmlns="http://www.w3.org/1999/xhtml" class="graph-node-card">
                        <span class="node-dot"></span>
                        <strong>{{ node.label }}</strong>
                      </div>
                    </foreignObject>
                  </g>
                </svg>
              </div>
              <aside v-if="selectedGraphNode" class="graph-detail">
                <div class="graph-detail-head">
                  <span>{{ selectedGraphNode.kind === 'location' ? '地点' : '角色' }}</span>
                  <strong>{{ selectedGraphNode.label }}</strong>
                </div>
                <p>{{ selectedGraphNode.detail || '暂无说明' }}</p>
                <div v-if="selectedGraphConnections.length" class="graph-connection-list">
                  <span>直接关联</span>
                  <button
                    v-for="connection in selectedGraphConnections"
                    :key="`${connection.id}-${connection.relation}`"
                    @click="selectGraphNode(connection.id)"
                  >
                    <strong>{{ connection.label }}</strong>
                    <small>{{ connection.relation }}</small>
                  </button>
                </div>
                <small>{{ memory.map?.fallbackReason || '图片地图未生成，显示关系图' }}</small>
              </aside>
            </div>
            <div v-else class="map-empty">暂无地图</div>
          </div>

          <div class="location-tree">
            <article
              v-for="row in visibleLocationRows"
              :key="row.location.name"
              class="location-item tree-location"
              :style="{ '--depth-offset': `${row.depth * 22}px` }"
            >
              <div class="item-title">
                <div class="location-title-wrap">
                  <button
                    v-if="row.hasChildren"
                    class="location-toggle"
                    :aria-label="isLocationCollapsed(row.location.name) ? '展开地点' : '收起地点'"
                    @click="toggleLocation(row.location.name)"
                  >
                    {{ isLocationCollapsed(row.location.name) ? '+' : '-' }}
                  </button>
                  <span v-else class="location-toggle ghost"></span>
                  <h3>{{ row.location.name }}</h3>
                </div>
                <span v-if="row.location.kind">{{ row.location.kind }}</span>
              </div>
              <p>{{ row.location.description }}</p>
              <div class="meta-line">
                <span v-if="row.location.status">状态：{{ row.location.status }}</span>
                <span v-if="row.location.parentName">上级：{{ row.location.parentName }}</span>
                <span v-if="row.location.relatedCharacters?.length">相关：{{ row.location.relatedCharacters.join('、') }}</span>
              </div>
            </article>
            <EmptyState v-if="!visibleLocationRows.length" text="暂无地点资料" />
          </div>
        </section>

        <section v-else-if="activeTab === 'ledger'" class="ledger-panel">
          <article class="settings-card ledger-hero">
            <div>
              <h2>逐章更新台账</h2>
              <p class="settings-hint">新版每次尝试都会把结果保存到服务器。旧版本已处理、但没有逐章明细的历史章节会单独标为“旧版覆盖”，不会算作逐章确认成功。</p>
            </div>
            <div class="ledger-progress">
              <span>AI资料已处理至</span>
              <strong v-if="ledgerSummary.processedIndex >= 0">{{ memory?.processedChapterTitle || `第 ${ledgerSummary.processedIndex + 1} 章` }}</strong>
              <strong v-else>尚未更新</strong>
              <small>当前阅读进度到第 {{ ledgerSummary.readingIndex + 1 }} 章</small>
            </div>
          </article>

          <div v-if="aiStore.ledgerSyncError" class="ledger-sync-warning">
            台账同步到服务器失败：{{ aiStore.ledgerSyncError }}
          </div>

          <div class="ledger-cards">
            <div class="ledger-card"><span>逐章确认成功</span><strong>{{ ledgerSummary.counts.success }}</strong><small>有成功记录</small></div>
            <div class="ledger-card"><span>按规则跳过</span><strong>{{ ledgerSummary.counts.skipped }}</strong><small>明确记录为无需 AI 更新</small></div>
            <div class="ledger-card" :class="{ warning: ledgerSummary.counts.failed > 0 }"><span>失败 / 待重试</span><strong>{{ ledgerSummary.counts.failed }}</strong><small>保留尝试次数和最后错误</small></div>
            <div class="ledger-card" :class="{ warning: ledgerSummary.counts.pending > 0 }"><span>已读但未更新</span><strong>{{ ledgerSummary.counts.pending }}</strong><small>还没有执行到这些章节</small></div>
            <div class="ledger-card"><span>旧版覆盖</span><strong>{{ ledgerSummary.counts.legacy }}</strong><small>仅有旧进度，没有逐章明细</small></div>
            <div class="ledger-card"><span>尚未读到</span><strong>{{ ledgerSummary.counts.unread }}</strong><small>超出当前阅读进度</small></div>
          </div>

          <section class="settings-card ledger-section">
            <button
              type="button"
              class="settings-card-head ledger-section-toggle"
              :class="{ 'is-collapsed': notUpdatedCollapsed }"
              :aria-expanded="!notUpdatedCollapsed"
              @click="toggleNotUpdatedSection"
            >
              <h2><span class="fold-caret" :class="{ open: !notUpdatedCollapsed }"></span>还没有更新的已读章节</h2>
              <span class="ledger-head-right">
                <span class="server-status" :class="{ active: !ledgerSummary.notUpdated.length }">
                  {{ ledgerSummary.notUpdated.length ? `${ledgerSummary.notUpdated.length} 章待处理` : '阅读范围内已全部覆盖' }}
                </span>
                <span class="ledger-toggle-text">{{ notUpdatedCollapsed ? '展开' : '收起' }}</span>
              </span>
            </button>
            <template v-if="!notUpdatedCollapsed">
              <div v-if="ledgerSummary.notUpdated.length" class="ledger-rows">
                <article v-for="row in visibleNotUpdatedRows" :key="row.index" class="ledger-row">
                  <span class="ledger-index">索引 {{ row.index }}</span>
                  <div class="ledger-row-main">
                    <strong>{{ row.title }}</strong>
                    <p v-if="row.status === 'failed'">
                      已尝试 {{ row.record?.attempts || 0 }} 次 · 最后错误：{{ row.record?.lastError || '未知错误' }}
                      <template v-if="row.record?.updatedAt"> · {{ formatTime(row.record.updatedAt) }}</template>
                    </p>
                    <p v-else>已经读到，但还没轮到这一章更新。</p>
                  </div>
                  <span class="ledger-badge" :class="`ledger-${row.status}`">{{ ledgerStatusLabel(row.status) }}</span>
                </article>
              </div>
              <p v-else class="settings-hint">当前阅读进度内的章节都有更新结果或旧版覆盖记录。</p>
              <button
                v-if="ledgerSummary.notUpdated.length > LEDGER_PREVIEW_COUNT"
                type="button"
                class="ledger-more-btn"
                @click="notUpdatedShowAll = !notUpdatedShowAll"
              >
                {{ notUpdatedShowAll ? `收起为前 ${LEDGER_PREVIEW_COUNT} 条` : `展开全部 ${ledgerSummary.notUpdated.length} 章` }}
              </button>
            </template>
          </section>

          <section class="settings-card ledger-section">
            <button
              type="button"
              class="settings-card-head ledger-section-toggle"
              :class="{ 'is-collapsed': recordedCollapsed }"
              :aria-expanded="!recordedCollapsed"
              @click="toggleRecordedSection"
            >
              <h2><span class="fold-caret" :class="{ open: !recordedCollapsed }"></span>最近的新版逐章记录</h2>
              <span class="ledger-head-right">
                <span class="server-status">{{ ledgerSummary.recorded.length }} 条</span>
                <span class="ledger-toggle-text">{{ recordedCollapsed ? '展开' : '收起' }}</span>
              </span>
            </button>
            <template v-if="!recordedCollapsed">
              <div v-if="ledgerSummary.recorded.length" class="ledger-rows">
                <article v-for="row in visibleRecordedRows" :key="row.index" class="ledger-row">
                  <span class="ledger-index">索引 {{ row.index }}</span>
                  <div class="ledger-row-main">
                    <strong>{{ row.title }}</strong>
                    <p>
                      尝试 {{ row.record?.attempts || 0 }} 次 · {{ formatTime(row.record?.updatedAt || 0) }}
                      <template v-if="row.record?.lastError"> · 成功前最后错误：{{ row.record.lastError }}</template>
                    </p>
                  </div>
                  <span class="ledger-badge" :class="`ledger-${row.status}`">{{ ledgerStatusLabel(row.status) }}</span>
                </article>
              </div>
              <p v-else class="settings-hint">新版还没有逐章记录。下一次更新成功、跳过或重试失败时，会自动写入这里。</p>
              <button
                v-if="ledgerSummary.recorded.length > LEDGER_PREVIEW_COUNT"
                type="button"
                class="ledger-more-btn"
                @click="recordedShowAll = !recordedShowAll"
              >
                {{ recordedShowAll ? `收起为前 ${LEDGER_PREVIEW_COUNT} 条` : `展开更多（最近 ${Math.min(50, ledgerSummary.recorded.length)} 条）` }}
              </button>
            </template>
          </section>
        </section>

        <section v-else class="settings-panel">
          <article class="settings-card source-card">
            <div class="settings-card-head">
              <h2>模型来源</h2>
              <span class="server-status" :class="{ active: canUseServerModel }">
                {{ canUseServerModel ? '可用后端配置' : '未授权后端配置' }}
              </span>
            </div>
            <div class="source-options">
              <button class="source-option" :class="{ active: configDraft.modelSource === 'browser' }" @click="configDraft.modelSource = 'browser'">
                自己配置模型
              </button>
              <button
                class="source-option"
                :class="{ active: configDraft.modelSource === 'server' }"
                :disabled="!canUseServerModel"
                @click="configDraft.modelSource = 'server'"
              >
                使用后端配置
              </button>
            </div>
            <p class="settings-hint">
              后端配置由管理员保存到服务器；只有开启 AI 模型权限的账号才能使用。自己配置仍只保存在当前浏览器。
            </p>
          </article>

          <div v-if="configDraft.modelSource === 'server'" class="settings-cards">
            <article class="settings-card">
              <div class="settings-card-head">
                <h2>后端文本模型</h2>
                <span class="server-status" :class="{ active: serverTextReady }">{{ serverTextReady ? '已启用' : '未配置' }}</span>
              </div>
              <p class="settings-hint">{{ serverConfig?.text.model || '管理员尚未配置文本模型' }}</p>
            </article>
            <article class="settings-card">
              <div class="settings-card-head">
                <h2>后端图片模型</h2>
                <span class="server-status" :class="{ active: serverImageReady }">{{ serverImageReady ? '已启用' : '未配置' }}</span>
              </div>
              <p class="settings-hint">{{ serverConfig?.image.model || '管理员尚未配置图片模型' }} · {{ serverConfig?.image.imageSize || '1024x1024' }}</p>
            </article>
            <article class="settings-card">
              <div class="settings-card-head">
                <h2>后端语音模型</h2>
                <span class="server-status" :class="{ active: serverSpeechReady }">{{ serverSpeechReady ? '已启用' : '未配置' }}</span>
              </div>
              <p class="settings-hint">{{ serverConfig?.speech.model || '管理员尚未配置 OpenAI Speech' }} · {{ serverConfig?.speech.voice || 'alloy' }}</p>
            </article>
          </div>

          <div v-else class="settings-cards">
            <article class="settings-card">
              <div class="settings-card-head">
                <h2>文本模型</h2>
                <label class="switch-line compact">
                  <input v-model="configDraft.textUseFullUrl" type="checkbox" />
                  <span class="switch-ui"></span>
                  <span>完整链接</span>
                </label>
              </div>
              <div class="settings-grid">
                <label class="field span-2">
                  <span>Base URL</span>
                  <input v-model="configDraft.textBaseUrl" placeholder="http://localhost:8825" />
                </label>
                <label class="field">
                  <span>模型</span>
                  <input v-model="configDraft.textModel" />
                </label>
                <label class="field">
                  <span>API Key</span>
                  <input v-model="configDraft.textApiKey" type="password" autocomplete="off" />
                </label>
              </div>
            </article>

            <article class="settings-card">
              <div class="settings-card-head">
                <h2>图片模型</h2>
                <label class="switch-line compact">
                  <input v-model="configDraft.imageUseFullUrl" type="checkbox" />
                  <span class="switch-ui"></span>
                  <span>完整链接</span>
                </label>
              </div>
              <div class="settings-grid">
                <label class="field span-2">
                  <span>Base URL</span>
                  <input v-model="configDraft.imageBaseUrl" placeholder="http://localhost:8826" />
                </label>
                <label class="field">
                  <span>模型</span>
                  <input v-model="configDraft.imageModel" />
                </label>
                <label class="field">
                  <span>尺寸</span>
                  <select v-model="configDraft.imageSize">
                    <option value="1024x1024">1024x1024</option>
                    <option value="1792x1024">1792x1024</option>
                    <option value="1024x1792">1024x1792</option>
                  </select>
                </label>
                <label class="field span-2">
                  <span>API Key</span>
                  <input v-model="configDraft.imageApiKey" type="password" autocomplete="off" />
                </label>
              </div>
            </article>
          </div>

          <article class="settings-card update-policy-card">
            <div class="settings-card-head">
              <h2>更新与重试策略</h2>
              <span class="server-status active">失败不跳章</span>
            </div>
            <div class="settings-grid">
              <label class="field">
                <span>失败重试间隔（秒）</span>
                <input v-model.number="configDraft.updateRetryIntervalSeconds" type="number" min="1" max="600" step="1" />
              </label>
              <label class="field">
                <span>每章最多尝试次数（0 为无限）</span>
                <input v-model.number="configDraft.updateMaxAttempts" type="number" min="0" max="1000" step="1" />
              </label>
              <label class="field span-2">
                <span>单次最多更新章节数（0 为直到当前阅读进度）</span>
                <input v-model.number="configDraft.updateMaxChapters" type="number" min="0" max="100000" step="1" />
              </label>
            </div>
            <p class="settings-hint">
              某一章更新失败时不会跳过：等待设定秒数后自动重试同一章，只有成功才继续下一章。默认每章可无限重试；顶部“后台更新到当前进度”与“后台跟随”由 NAS 上的常驻服务执行，关闭或刷新浏览器都会继续，断点暂存在 NAS 上，重启服务后自动续跑。
            </p>
          </article>

          <div v-if="configDraft.modelSource === 'browser'" class="settings-footer">
            <label class="switch-line proxy-option">
              <input v-model="configDraft.useBackendProxy" type="checkbox" />
              <span class="switch-ui"></span>
              <span>使用后端代理调用模型</span>
            </label>
          </div>
          <div class="settings-actions">
            <button class="primary-btn" @click="saveConfig">保存配置</button>
            <button class="danger-btn" :disabled="aiStore.isBusy" @click="resetMemory">重置 AI资料</button>
          </div>

          <section v-if="isServerModelAdmin" class="admin-model-panel">
            <div class="admin-model-head">
              <h2>后端模型配置</h2>
              <button class="primary-btn" @click="saveServerConfig">保存后端配置</button>
            </div>
            <div class="settings-cards">
              <article class="settings-card">
                <div class="settings-card-head">
                  <h2>文本模型</h2>
                  <label class="switch-line compact">
                    <input v-model="serverConfigDraft.text.enabled" type="checkbox" />
                    <span class="switch-ui"></span>
                    <span>启用</span>
                  </label>
                </div>
                <div class="settings-grid">
                  <label class="field span-2">
                    <span>Base URL</span>
                    <input v-model="serverConfigDraft.text.baseUrl" placeholder="https://api.openai.com" />
                  </label>
                  <label class="field">
                    <span>模型</span>
                    <input v-model="serverConfigDraft.text.model" placeholder="gpt-4o-mini" />
                  </label>
                  <label class="field">
                    <span>API Key</span>
                    <input v-model="serverConfigDraft.text.apiKey" type="password" autocomplete="off" />
                  </label>
                  <label class="switch-line compact">
                    <input v-model="serverConfigDraft.text.useFullUrl" type="checkbox" />
                    <span class="switch-ui"></span>
                    <span>完整链接</span>
                  </label>
                </div>
              </article>

              <article class="settings-card">
                <div class="settings-card-head">
                  <h2>图片模型</h2>
                  <label class="switch-line compact">
                    <input v-model="serverConfigDraft.image.enabled" type="checkbox" />
                    <span class="switch-ui"></span>
                    <span>启用</span>
                  </label>
                </div>
                <div class="settings-grid">
                  <label class="field span-2">
                    <span>Base URL</span>
                    <input v-model="serverConfigDraft.image.baseUrl" placeholder="https://api.openai.com" />
                  </label>
                  <label class="field">
                    <span>模型</span>
                    <input v-model="serverConfigDraft.image.model" placeholder="gpt-image-1" />
                  </label>
                  <label class="field">
                    <span>尺寸</span>
                    <select v-model="serverConfigDraft.image.imageSize">
                      <option value="1024x1024">1024x1024</option>
                      <option value="1792x1024">1792x1024</option>
                      <option value="1024x1792">1024x1792</option>
                    </select>
                  </label>
                  <label class="field span-2">
                    <span>API Key</span>
                    <input v-model="serverConfigDraft.image.apiKey" type="password" autocomplete="off" />
                  </label>
                  <label class="switch-line compact">
                    <input v-model="serverConfigDraft.image.useFullUrl" type="checkbox" />
                    <span class="switch-ui"></span>
                    <span>完整链接</span>
                  </label>
                </div>
              </article>

              <article class="settings-card">
                <div class="settings-card-head">
                  <h2>OpenAI Speech</h2>
                  <label class="switch-line compact">
                    <input v-model="serverConfigDraft.speech.enabled" type="checkbox" />
                    <span class="switch-ui"></span>
                    <span>启用</span>
                  </label>
                </div>
                <div class="settings-grid">
                  <label class="field span-2">
                    <span>Base URL</span>
                    <input v-model="serverConfigDraft.speech.baseUrl" placeholder="https://api.openai.com" />
                  </label>
                  <label class="field">
                    <span>模型</span>
                    <input v-model="serverConfigDraft.speech.model" placeholder="gpt-4o-mini-tts" />
                  </label>
                  <label class="field">
                    <span>音色</span>
                    <input v-model="serverConfigDraft.speech.voice" placeholder="alloy" />
                  </label>
                  <label class="field">
                    <span>格式</span>
                    <select v-model="serverConfigDraft.speech.responseFormat">
                      <option value="mp3">mp3</option>
                      <option value="wav">wav</option>
                      <option value="opus">opus</option>
                      <option value="flac">flac</option>
                      <option value="pcm">pcm</option>
                    </select>
                  </label>
                  <label class="field">
                    <span>API Key</span>
                    <input v-model="serverConfigDraft.speech.apiKey" type="password" autocomplete="off" />
                  </label>
                  <label class="switch-line compact">
                    <input v-model="serverConfigDraft.speech.useFullUrl" type="checkbox" />
                    <span class="switch-ui"></span>
                    <span>完整链接</span>
                  </label>
                </div>
              </article>
            </div>
          </section>
        </section>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineComponent, h, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { saveAiModelConfig } from '../api/aiModel'
import { getBookContent, getChapterList, getShelfBook } from '../api/bookshelf'
import { useAiBookStore } from '../stores/aiBook'
import { useAppStore } from '../stores/app'
import { useReaderStore } from '../stores/reader'
import type {
  AiBookCharacter,
  AiBookConfig,
  AiBookLocation,
  AiBookMemory,
  AiBookRelationship,
  AiServerModelConfig,
  Book,
  BookChapter,
} from '../types'
import { buildAiBookRelationshipGraph, layoutAiBookRelationshipGraph } from '../utils/aiBookGraph'
import { buildAiBookLedgerSummary, type AiBookLedgerDisplayStatus } from '../utils/aiBookLedger'
import { buildAiBookLocationRows, groupAiBookWorldview } from '../utils/aiBookPresentation'
import { collapseWhitespace, summarizeDisplayError } from '../utils/httpError'
import {
  fetchBackgroundRunnerStatus,
  isBackgroundTaskActive,
  startBackgroundRunnerTask,
  stopBackgroundRunnerTask,
  type BackgroundRunnerStatus,
} from '../utils/aiBookBackgroundRunner'

type AiTab = 'overview' | 'ledger' | 'characters' | 'relationships' | 'map' | 'settings'

const EmptyState = defineComponent({
  props: { text: { type: String, required: true } },
  setup(props) {
    return () => h('div', { class: 'empty-state' }, props.text)
  },
})

const route = useRoute()
const router = useRouter()
const aiStore = useAiBookStore()
const appStore = useAppStore()
const readerStore = useReaderStore()

const loading = ref(true)
const activeTab = ref<AiTab>('overview')
const aiContentRef = ref<HTMLElement | null>(null)
const isHeaderCollapsed = ref(false)
let lastContentScrollTop = 0
let scrollGestureDelta = 0
watch(isHeaderCollapsed, (collapsed) => {
  document.documentElement.classList.toggle('ai-mobile-immersive', collapsed)
})
watch(activeTab, () => {
  isHeaderCollapsed.value = false
  scrollGestureDelta = 0
  lastContentScrollTop = 0
  aiContentRef.value?.scrollTo({ top: 0 })
})

function expandHeader() {
  isHeaderCollapsed.value = false
  scrollGestureDelta = 0
}

function onContentScroll(event: Event) {
  const el = event.target as HTMLElement
  const top = el.scrollTop
  const step = top - lastContentScrollTop
  lastContentScrollTop = top
  if (!window.matchMedia('(max-width: 768px)').matches) {
    isHeaderCollapsed.value = false
    scrollGestureDelta = 0
    return
  }
  if (Math.abs(step) < 0.5) return
  if ((step > 0 && scrollGestureDelta < 0) || (step < 0 && scrollGestureDelta > 0)) {
    scrollGestureDelta = 0
  }
  scrollGestureDelta += step
  if (!isHeaderCollapsed.value && top > 100 && scrollGestureDelta > 80) {
    isHeaderCollapsed.value = true
    scrollGestureDelta = 0
  } else if (isHeaderCollapsed.value && (top < 40 || scrollGestureDelta < -180)) {
    isHeaderCollapsed.value = false
    scrollGestureDelta = 0
  }
}
const book = ref<Book | null>(null)
const chapters = ref<BookChapter[]>([])
const configDraft = reactive<AiBookConfig>({ ...aiStore.config })
const serverConfigDraft = reactive<AiServerModelConfig>(createEmptyServerModelConfig())
const selectedGraphNodeId = ref('')
const characterSearch = ref('')
const collapsedLocationIds = ref(new Set<string>())
const collapsedWorldviewCategories = ref(new Set<string>())

const tabs: Array<{ key: AiTab; label: string }> = [
  { key: 'overview', label: '总览' },
  { key: 'ledger', label: '更新台账' },
  { key: 'characters', label: '角色' },
  { key: 'relationships', label: '关系' },
  { key: 'map', label: '地图' },
  { key: 'settings', label: '设置' },
]

const memory = computed(() => aiStore.memory)
const currentLedger = computed(() => book.value ? aiStore.updateLedger.books[book.value.bookUrl] || null : null)
const ledgerSummary = computed(() => buildAiBookLedgerSummary({
  ledger: currentLedger.value,
  chapters: chapters.value,
  processedChapterIndex: memory.value?.processedChapterIndex,
  readingIndex: resolveCurrentIndex(book.value),
}))
const LEDGER_PREVIEW_COUNT = 10
const notUpdatedCollapsed = ref(false)
const recordedCollapsed = ref(false)
const notUpdatedShowAll = ref(false)
const recordedShowAll = ref(false)
const visibleNotUpdatedRows = computed(() => {
  const rows = ledgerSummary.value.notUpdated
  return notUpdatedShowAll.value ? rows : rows.slice(0, LEDGER_PREVIEW_COUNT)
})
const visibleRecordedRows = computed(() => {
  const rows = ledgerSummary.value.recorded.slice(0, 50)
  return recordedShowAll.value ? rows : rows.slice(0, LEDGER_PREVIEW_COUNT)
})

function toggleNotUpdatedSection() {
  notUpdatedCollapsed.value = !notUpdatedCollapsed.value
  if (notUpdatedCollapsed.value) notUpdatedShowAll.value = false
}

function toggleRecordedSection() {
  recordedCollapsed.value = !recordedCollapsed.value
  if (recordedCollapsed.value) recordedShowAll.value = false
}
const canUseServerModel = computed(() => aiStore.canUseServerModel || aiStore.isServerModelAdmin)
const isServerModelAdmin = computed(() => aiStore.isServerModelAdmin)
const serverConfig = computed(() => aiStore.serverModelConfig?.config || null)
const serverTextReady = computed(() => Boolean(serverConfig.value?.text.enabled && serverConfig.value.text.baseUrl && serverConfig.value.text.model))
const serverImageReady = computed(() => Boolean(serverConfig.value?.image.enabled && serverConfig.value.image.baseUrl && serverConfig.value.image.model))
const serverSpeechReady = computed(() => Boolean(serverConfig.value?.speech.enabled && serverConfig.value.speech.baseUrl && serverConfig.value.speech.model))
const worldviewGroups = computed(() => groupAiBookWorldview(memory.value?.worldview || [], collapsedWorldviewCategories.value))
const importantCharacters = computed(() => normalizeDisplayCharacters(memory.value?.characters || []))
const filteredCharacters = computed(() => filterCharacters(importantCharacters.value, characterSearch.value))
const displayRelationships = computed(() => normalizeDisplayRelationships(memory.value?.relationships || []))
const displayLocations = computed(() => normalizeDisplayLocations(memory.value?.locations || []))
const visibleLocationRows = computed(() => buildAiBookLocationRows(displayLocations.value, collapsedLocationIds.value))
const displayMemory = computed<AiBookMemory | null>(() => memory.value
  ? {
      ...memory.value,
      characters: importantCharacters.value,
      relationships: displayRelationships.value,
      locations: displayLocations.value,
    }
  : null)
const relationshipGraph = computed(() => displayMemory.value
  ? buildAiBookRelationshipGraph(displayMemory.value)
  : { nodes: [], links: [] })
const activeGraphNodeId = computed(() => {
  const selected = selectedGraphNodeId.value
  if (selected && relationshipGraph.value.nodes.some((node) => node.id === selected)) {
    return selected
  }
  return relationshipGraph.value.nodes[0]?.id || ''
})
const graphLayout = computed(() => layoutAiBookRelationshipGraph(relationshipGraph.value, activeGraphNodeId.value))
const selectedGraphNode = computed(() => {
  return graphLayout.value.nodes.find((node) => node.id === activeGraphNodeId.value)
    || graphLayout.value.nodes[0]
    || null
})
const selectedGraphConnections = computed(() => {
  const current = selectedGraphNode.value
  if (!current) return []
  return graphLayout.value.links
    .filter((link) => link.source === current.id || link.target === current.id)
    .map((link) => {
      const otherId = link.source === current.id ? link.target : link.source
      const other = graphLayout.value.nodes.find((node) => node.id === otherId)
      return other ? { id: other.id, label: other.label, relation: link.label } : null
    })
    .filter((item): item is { id: string; label: string; relation: string } => Boolean(item))
})
const progressText = computed(() => {
  const index = memory.value?.processedChapterIndex
  if (index == null) return '尚未生成'
  return `已更新至第 ${index + 1} 章`
})
const bgStatus = ref<BackgroundRunnerStatus | null>(null)
const bgActionBusy = ref(false)
let bgPollTimer: ReturnType<typeof setInterval> | null = null
let bgPolling = false
let lastBgProcessedSeen: number | null = null
let lastBgMemoryRefreshAt = 0

const bgBookTask = computed(() => {
  const currentBook = book.value
  const status = bgStatus.value
  if (!currentBook || !status) return null
  if (status.task && status.task.bookUrl === currentBook.bookUrl) return status.task
  return status.lastByBook[currentBook.bookUrl] || null
})
const isBgTaskActiveForBook = computed(() => isBackgroundTaskActive(bgBookTask.value))
const isFollowActive = computed(() => {
  const task = bgBookTask.value
  return isBackgroundTaskActive(task) && task?.mode === 'follow'
})

const statusNotice = computed(() => {
  const bgTask = bgBookTask.value
  if (!aiStore.isUpdating && bgTask) {
    if (isBackgroundTaskActive(bgTask)) {
      return {
        label: bgTask.status === 'waiting'
          ? '后台等待重试'
          : bgTask.status === 'idle-waiting'
            ? '后台跟随中'
            : bgTask.status === 'stopping'
              ? '后台停止中'
              : bgTask.mode === 'follow' ? '后台跟随更新中' : '后台更新中',
        summary: bgTask.message,
        detail: bgTask.lastError || '',
        isError: false,
        background: true,
      }
    }
    if (bgTask.status === 'failed') {
      return {
        label: '后台更新已停止',
        summary: bgTask.message,
        detail: bgTask.lastError || '',
        isError: true,
        background: false,
      }
    }
    if (bgTask.status === 'completed') {
      return {
        label: '后台更新完成',
        summary: bgTask.message,
        detail: '',
        isError: false,
        background: true,
      }
    }
  }

  const source = aiStore.statusText || memory.value?.lastError || ''
  if (!source.trim()) return null
  const isLastError = !aiStore.statusText && Boolean(memory.value?.lastError)
  const isWaiting = aiStore.phase === 'waiting'
  const summary = summarizeDisplayError(source)
  const normalizedSource = collapseWhitespace(source)
  const hasDetail = normalizedSource !== summary && source.trim().length > summary.length + 20
  return {
    label: isWaiting
      ? '等待重试'
      : aiStore.phase === 'error' ? '生成失败' : isLastError ? '上次尝试提示' : '状态',
    summary: isLastError
      ? `${summary}（重试未在进行中，点击“后台更新到当前进度”可在 NAS 后台继续自动重试，关闭浏览器也不中断）`
      : summary,
    detail: hasDetail ? source.trim() : '',
    isError: aiStore.phase === 'error' || isWaiting,
    background: false,
  }
})

watch(
  () => aiStore.config,
  (next) => Object.assign(configDraft, next),
  { deep: true },
)

watch(
  () => aiStore.serverModelConfig?.config,
  (next) => {
    if (next) Object.assign(serverConfigDraft, cloneServerModelConfig(next))
  },
  { deep: true },
)

onMounted(async () => {
  await appStore.fetchUserInfo()
  aiStore.refreshConfig()
  await aiStore.loadServerModelConfig({ force: true })
  Object.assign(configDraft, aiStore.config)
  if (aiStore.serverModelConfig?.config) {
    Object.assign(serverConfigDraft, cloneServerModelConfig(aiStore.serverModelConfig.config))
  }
  const bookUrl = String(route.query.bookUrl || '')
  if (!bookUrl) {
    router.replace('/')
    return
  }
  try {
    book.value = await getShelfBook(bookUrl)
    await aiStore.load(book.value)
    chapters.value = await getChapterList({
      bookUrl: book.value.bookUrl,
      bookSourceUrl: book.value.origin,
    }).catch(() => [])
    void pollBackgroundStatus()
    bgPollTimer = setInterval(() => void pollBackgroundStatus(), 3000)
  } catch (error) {
    appStore.showToast((error as Error).message || 'AI资料加载失败', 'error')
    router.replace('/')
  } finally {
    loading.value = false
  }
})

onBeforeUnmount(() => {
  document.documentElement.classList.remove('ai-mobile-immersive')
  if (bgPollTimer) {
    clearInterval(bgPollTimer)
    bgPollTimer = null
  }
})

async function pollBackgroundStatus() {
  if (bgPolling) return
  bgPolling = true
  try {
    const prevActive = isBgTaskActiveForBook.value
    const next = await fetchBackgroundRunnerStatus()
    bgStatus.value = next
    const currentBook = book.value
    if (!currentBook) return
    const task = next.task?.bookUrl === currentBook.bookUrl ? next.task : next.lastByBook[currentBook.bookUrl]
    if (!task) return

    const processed = task.processedChapters || 0
    const finishedNow = prevActive && !isBackgroundTaskActive(task)
    const advanced = lastBgProcessedSeen != null && processed > lastBgProcessedSeen
    lastBgProcessedSeen = processed

    const now = Date.now()
    if (finishedNow || (advanced && now - lastBgMemoryRefreshAt > 8000)) {
      lastBgMemoryRefreshAt = now
      await Promise.all([
        aiStore.load(currentBook).catch(() => undefined),
        aiStore.loadUpdateLedger(true).catch(() => undefined),
      ])
    } else if (isBackgroundTaskActive(task) && activeTab.value === 'ledger' && now - lastBgMemoryRefreshAt > 10000) {
      lastBgMemoryRefreshAt = now
      void aiStore.loadUpdateLedger(true)
    }
  } catch {
    // Keep last known snapshot; local controls still work when runner is offline.
  } finally {
    bgPolling = false
  }
}

function goBack() {
  router.back()
}

async function toggleEnabled(event: Event) {
  if (!book.value) return
  const enabled = (event.target as HTMLInputElement).checked
  try {
    await aiStore.setEnabled(book.value, enabled)
    appStore.showToast(enabled ? '已开启自动更新' : '已关闭自动更新', 'success')
  } catch (error) {
    appStore.showToast((error as Error).message || '设置失败', 'error')
  }
}

async function updateToCurrent() {
  if (!book.value || !memory.value) return
  if (!chapters.value.length) {
    appStore.showToast('目录未加载，无法更新', 'warning')
    return
  }
  if (bgActionBusy.value) return
  let latestBook: Book
  try {
    latestBook = await getShelfBook(book.value.bookUrl)
    book.value = latestBook
  } catch (error) {
    appStore.showToast((error as Error).message || '读取当前阅读进度失败', 'error')
    return
  }
  const targetIndex = resolveCurrentIndex(latestBook)

  bgActionBusy.value = true
  try {
    const task = await startBackgroundRunnerTask({
      bookUrl: latestBook.bookUrl,
      mode: 'once',
      targetIndex,
      config: resolveBackgroundModelConfig(),
    })
    bgStatus.value = {
      ...(bgStatus.value || {
        ok: true,
        running: true,
        desiredMode: 'once',
        desiredBookUrl: latestBook.bookUrl,
        task: null,
        lastByBook: {},
        serverTime: Date.now(),
      }),
      task,
      lastByBook: { ...(bgStatus.value?.lastByBook || {}), [latestBook.bookUrl]: task },
    }
    appStore.showToast('已交给 NAS 后台更新，关闭或刷新浏览器都会继续', 'success')
    return
  } catch (error) {
    appStore.showToast(
      `后台服务未连接（${(error as Error).message || '未知原因'}），本次改用当前页面更新，请保持页面开启`,
      'warning',
    )
  } finally {
    bgActionBusy.value = false
  }

  await runLocalUpdateToCurrent(latestBook, targetIndex)
}

function resolveBackgroundModelConfig() {
  const current = aiStore.refreshConfig()
  if (current.modelSource === 'browser' && !current.textBaseUrl.trim() && aiStore.canUseServerModel) {
    return { ...current, modelSource: 'server' as const, useBackendProxy: true }
  }
  return current
}

async function runLocalUpdateToCurrent(latestBook: Book, targetIndex: number) {
  try {
    const result = await aiStore.updateToCurrent({
      book: latestBook,
      chapters: chapters.value,
      targetIndex,
      getChapterContent: resolveChapterContent,
    })
    if (!result) return
    if (result.outcome === 'stopped') {
      appStore.showToast('已停止更新，已完成的章节已保存', 'success')
      return
    }
    if (result.outcome === 'failed') {
      appStore.showToast(result.error || 'AI资料更新失败', 'error')
      return
    }
    if (result.outcome === 'nothing' || result.processedChapters === 0) {
      appStore.showToast('当前进度已更新', 'success')
      return
    }
    if (!result.reachedTarget) {
      appStore.showToast(`本次已更新 ${result.processedChapters} 章，达到单次上限，可再次点击继续`, 'success')
      return
    }
    appStore.showToast('AI资料已更新', 'success')
  } catch (error) {
    appStore.showToast((error as Error).message || 'AI资料更新失败', 'error')
  }
}

async function stopUpdate() {
  const bookUrl = book.value?.bookUrl
  const tasks: Promise<unknown>[] = []
  if (aiStore.isUpdating) aiStore.stopUpdate()
  if (isBgTaskActiveForBook.value && bookUrl) {
    bgActionBusy.value = true
    tasks.push(
      stopBackgroundRunnerTask(bookUrl)
        .then(() => pollBackgroundStatus())
        .catch((error) => {
          appStore.showToast((error as Error).message || '停止后台更新失败', 'error')
        })
        .finally(() => {
          bgActionBusy.value = false
        }),
    )
  }
  await Promise.all(tasks)
}

async function toggleFollowMode() {
  if (!book.value || bgActionBusy.value) return
  const bookUrl = book.value.bookUrl
  bgActionBusy.value = true
  try {
    if (isFollowActive.value) {
      await stopBackgroundRunnerTask(bookUrl)
      await pollBackgroundStatus()
      appStore.showToast('已关闭后台跟随更新，已完成的章节均已保存', 'success')
      return
    }
    if (!chapters.value.length) {
      appStore.showToast('目录未加载，无法开启后台跟随', 'warning')
      return
    }
    const latestBook = await getShelfBook(bookUrl)
    book.value = latestBook
    const task = await startBackgroundRunnerTask({
      bookUrl,
      mode: 'follow',
      targetIndex: resolveCurrentIndex(latestBook),
      config: resolveBackgroundModelConfig(),
    })
    bgStatus.value = {
      ...(bgStatus.value || {
        ok: true,
        running: true,
        desiredMode: 'follow',
        desiredBookUrl: bookUrl,
        task: null,
        lastByBook: {},
        serverTime: Date.now(),
      }),
      task,
      lastByBook: { ...(bgStatus.value?.lastByBook || {}), [bookUrl]: task },
    }
    appStore.showToast('已开启后台跟随：NAS 会持续跟踪阅读进度更新 AI 资料，关闭浏览器也会继续', 'success')
  } catch (error) {
    appStore.showToast((error as Error).message || '后台跟随操作失败', 'error')
  } finally {
    bgActionBusy.value = false
  }
}

async function redrawMap() {
  if (!book.value) return
  const next = await aiStore.redrawMap(book.value)
  if (next?.map?.imageUrl) {
    appStore.showToast('地图已更新', 'success')
  } else {
    appStore.showToast('图片地图不可用，已显示关系图', 'warning')
  }
}

function selectGraphNode(id: string) {
  selectedGraphNodeId.value = id
}

function toggleLocation(name: string) {
  const key = normalizeKey(name)
  const next = new Set(collapsedLocationIds.value)
  if (next.has(key)) {
    next.delete(key)
  } else {
    next.add(key)
  }
  collapsedLocationIds.value = next
}

function isLocationCollapsed(name: string) {
  return collapsedLocationIds.value.has(normalizeKey(name))
}

function toggleWorldviewGroup(category: string) {
  const key = normalizeKey(category)
  const next = new Set(collapsedWorldviewCategories.value)
  if (next.has(key)) {
    next.delete(key)
  } else {
    next.add(key)
  }
  collapsedWorldviewCategories.value = next
}

function graphLabelWidth(label: string) {
  return Math.max(44, Math.min(108, label.length * 14 + 22))
}

function saveConfig() {
  if (configDraft.modelSource === 'server' && !canUseServerModel.value) {
    appStore.showToast('当前账号没有使用后端模型配置的权限', 'warning')
    configDraft.modelSource = 'browser'
  }
  aiStore.persistConfig({ ...configDraft })
  appStore.showToast('AI配置已保存', 'success')
}

async function saveServerConfig() {
  if (!isServerModelAdmin.value) return
  try {
    const saved = await saveAiModelConfig(cloneServerModelConfig(serverConfigDraft))
    aiStore.serverModelConfig = saved
    Object.assign(serverConfigDraft, cloneServerModelConfig(saved.config))
    appStore.showToast('后端模型配置已保存', 'success')
  } catch (error) {
    appStore.showToast((error as Error).message || '后端模型配置保存失败', 'error')
  }
}

async function resetMemory() {
  if (!book.value) return
  if (!confirm('确定重置当前书的 AI资料？')) return
  await aiStore.reset(book.value)
  appStore.showToast('AI资料已重置', 'success')
}

function resolveCurrentIndex(sourceBook: Book | null = book.value) {
  const currentIndex = Math.max(0, Number(sourceBook?.durChapterIndex) || 0)
  return Math.max(0, Math.min(chapters.value.length - 1, currentIndex))
}

async function resolveChapterContent(index: number, chapter: BookChapter) {
  if (readerStore.book?.bookUrl === book.value?.bookUrl) {
    const content = await readerStore.fetchChapterContent(index)
    if (content) return content
  }
  return getBookContent({
    chapterUrl: chapter.url,
    bookSourceUrl: book.value?.origin,
  })
}

function formatTime(value: number) {
  return new Date(value).toLocaleString()
}

function ledgerStatusLabel(status: AiBookLedgerDisplayStatus) {
  const labels: Record<AiBookLedgerDisplayStatus, string> = {
    success: '成功',
    skipped: '已跳过',
    failed: '失败 / 待重试',
    pending: '未更新',
    legacy: '旧版覆盖',
    unread: '未读到',
  }
  return labels[status]
}

function normalizeDisplayCharacters(characters: AiBookCharacter[]) {
  const byName = new Map<string, AiBookCharacter>()
  for (const character of characters) {
    if (!character.name || isLowImportance(character.importance)) continue
    const key = normalizeKey(character.name)
    const existing = byName.get(key)
    byName.set(key, existing ? mergeDisplayCharacter(existing, character) : character)
  }
  return [...byName.values()]
}

function filterCharacters(characters: AiBookCharacter[], query: string) {
  const normalizedQuery = normalizeSearch(query)
  if (!normalizedQuery) return characters
  return characters.filter((character) => normalizeSearch([
    character.name,
    character.aliases?.join(' '),
    character.status,
    character.faction,
    character.location,
    character.description,
  ].filter(Boolean).join(' ')).includes(normalizedQuery))
}

function normalizeDisplayRelationships(relationships: AiBookRelationship[]) {
  const byPair = new Map<string, AiBookRelationship>()
  for (const relationship of relationships) {
    if (
      !relationship.source
      || !relationship.target
      || !relationship.relation
      || normalizeKey(relationship.source) === normalizeKey(relationship.target)
      || isLowImportance(relationship.importance)
      || isLowValueRelationship(relationship)
    ) {
      continue
    }
    const key = relationshipKey(relationship.source, relationship.target, relationship.relation)
    const existing = byPair.get(key)
    byPair.set(key, existing ? mergeDisplayRelationship(existing, relationship) : relationship)
  }
  return [...byPair.values()]
}

function normalizeDisplayLocations(locations: AiBookLocation[]) {
  const byName = new Map<string, AiBookLocation>()
  for (const location of locations) {
    if (!location.name || isLowImportance(location.importance)) continue
    const parentName = location.parentName && normalizeKey(location.parentName) !== normalizeKey(location.name)
      ? location.parentName
      : undefined
    const normalized = { ...location, parentName }
    const key = normalizeKey(location.name)
    const existing = byName.get(key)
    byName.set(key, existing ? mergeDisplayLocation(existing, normalized) : normalized)
  }
  return [...byName.values()]
}

function mergeDisplayCharacter(current: AiBookCharacter, next: AiBookCharacter): AiBookCharacter {
  return {
    ...current,
    aliases: uniqueStrings([...(current.aliases || []), ...(next.aliases || [])]),
    status: richerString(current.status, next.status),
    faction: current.faction || next.faction,
    location: current.location || next.location,
    description: richerString(current.description, next.description),
    lastSeenChapter: current.lastSeenChapter || next.lastSeenChapter,
    importance: preferImportance(current.importance, next.importance),
  }
}

function mergeDisplayRelationship(current: AiBookRelationship, next: AiBookRelationship): AiBookRelationship {
  return {
    ...current,
    status: richerString(current.status, next.status),
    description: richerString(current.description, next.description),
    importance: preferImportance(current.importance, next.importance),
  }
}

function mergeDisplayLocation(current: AiBookLocation, next: AiBookLocation): AiBookLocation {
  return {
    ...current,
    kind: current.kind || next.kind,
    parentName: current.parentName || next.parentName,
    description: richerString(current.description, next.description),
    status: richerString(current.status, next.status),
    relatedCharacters: uniqueStrings([...(current.relatedCharacters || []), ...(next.relatedCharacters || [])]),
    firstSeenChapter: current.firstSeenChapter || next.firstSeenChapter,
    importance: preferImportance(current.importance, next.importance),
  }
}

function relationshipKey(source: string, target: string, relation: string) {
  return `${[normalizeKey(source), normalizeKey(target)].sort().join('::')}::${normalizeKey(relation)}`
}

function isLowValueRelationship(relationship: AiBookRelationship) {
  if (importanceRank(relationship.importance) >= 2) return false
  const relation = normalizeKey(relationship.relation)
  if (!['认识', '见过', '路过', '同村', '同校', '位于', '相关'].includes(relation)) return false
  return normalizeKey(relationship.description || relationship.status || '').length < 18
}

function normalizeSearch(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

function normalizeKey(value: string | undefined) {
  return (value || '')
    .trim()
    .toLowerCase()
    .replace(/[·•・]/g, '.')
    .replace(/\s+/g, '')
}

function isLowImportance(value: string | undefined) {
  const key = normalizeKey(value)
  if (!key) return false
  return ['low', '低', '低重要性', '不重要', '路人', '背景', 'minor', 'background', 'oneoff', '一次性']
    .some((term) => key.includes(term))
}

function importanceRank(value: string | undefined) {
  const key = normalizeKey(value)
  if (key.includes('high') || key.includes('高')) return 3
  if (key.includes('medium') || key.includes('中')) return 2
  if (isLowImportance(value)) return 1
  return 0
}

function richerString(current: string | undefined, next: string | undefined) {
  if (!current) return next || ''
  if (!next) return current
  return next.length > current.length ? next : current
}

function preferImportance(current: string | undefined, next: string | undefined) {
  return importanceRank(next) > importanceRank(current) ? next : current || next
}

function uniqueStrings(values: string[]) {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const key = normalizeKey(value)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

function createEmptyServerModelConfig(): AiServerModelConfig {
  return {
    text: {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'gpt-4o-mini',
      useFullUrl: false,
    },
    image: {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'gpt-image-1',
      useFullUrl: false,
      imageSize: '1024x1024',
    },
    speech: {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: 'gpt-4o-mini-tts',
      useFullUrl: false,
      voice: 'alloy',
      responseFormat: 'mp3',
    },
  }
}

function cloneServerModelConfig(config: AiServerModelConfig): AiServerModelConfig {
  return JSON.parse(JSON.stringify(config)) as AiServerModelConfig
}
</script>

<style scoped>
.ai-book-view {
  height: 100%;
  overflow: hidden;
  background: var(--color-bg);
  color: var(--color-text);
}

.ai-loading {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--color-text-secondary);
}

.ai-shell {
  height: 100%;
  display: flex;
  flex-direction: column;
  max-width: 1240px;
  margin: 0 auto;
  padding: 16px 28px 22px;
  box-sizing: border-box;
  min-height: 0;
}

.ai-header {
  display: flex;
  justify-content: space-between;
  gap: 18px;
  align-items: center;
  border-bottom: 1px solid var(--color-border-light);
  padding-bottom: 12px;
}

.title-stack {
  min-width: 0;
}

.title-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.ai-header h1 {
  margin: 0;
  min-width: 0;
  font-size: 24px;
  line-height: 1.2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-header p,
.map-toolbar p {
  margin: 4px 0 0;
  color: var(--color-text-tertiary);
  font-size: 13px;
}

.back-btn,
.secondary-btn,
.primary-btn,
.danger-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 34px;
  padding: 0 13px;
  border-radius: 8px;
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
  background: var(--color-bg-elevated);
  font-weight: 600;
  cursor: pointer;
}

.back-btn svg {
  width: 16px;
  height: 16px;
}

.back-btn {
  flex: 0 0 auto;
  background: transparent;
}

.primary-btn {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: #fff;
}

.danger-btn {
  color: var(--color-danger, #d14b4b);
}

.stop-update-btn {
  background: var(--color-danger, #d14b4b);
  border-color: var(--color-danger, #d14b4b);
}

.primary-btn:disabled,
.secondary-btn:disabled,
.danger-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.header-actions,
.settings-actions,
.map-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
}

.header-actions {
  flex-wrap: wrap;
  justify-content: flex-end;
}

.follow-btn.active {
  border-color: var(--color-primary);
  color: var(--color-primary);
  background: rgba(201, 127, 58, 0.1);
}

.enable-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.enable-switch input {
  display: none;
}

.enable-switch span {
  width: 36px;
  height: 20px;
  border-radius: 999px;
  background: var(--color-border);
  position: relative;
  transition: background var(--duration-fast);
}

.enable-switch span::after {
  content: "";
  position: absolute;
  width: 16px;
  height: 16px;
  left: 2px;
  top: 2px;
  border-radius: 50%;
  background: #fff;
  transition: transform var(--duration-fast);
}

.enable-switch input:checked + span {
  background: var(--color-primary);
}

.enable-switch input:checked + span::after {
  transform: translateX(16px);
}

.status-strip {
  margin-top: 14px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(201, 127, 58, 0.12);
  color: var(--color-text-secondary);
  font-size: 13px;
  flex: 0 0 auto;
  max-height: 240px;
  overflow: hidden;
}

.status-strip.error {
  background: rgba(209, 75, 75, 0.12);
}

.status-strip.background {
  background: rgba(63, 145, 95, 0.12);
}

.status-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.status-main strong {
  flex: 0 0 auto;
  color: var(--color-text);
  font-weight: 700;
}

.status-main p {
  min-width: 0;
  margin: 0;
  line-height: 1.55;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.status-detail {
  margin-top: 8px;
}

.status-detail summary {
  width: fit-content;
  cursor: pointer;
  color: var(--color-primary);
  font-weight: 700;
}

.status-detail pre {
  max-height: 150px;
  margin: 8px 0 0;
  padding: 10px;
  overflow: auto;
  border-radius: 6px;
  border: 1px solid rgba(209, 75, 75, 0.18);
  background: rgba(255, 255, 255, 0.46);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
}

.tabs {
  display: flex;
  gap: 4px;
  margin-top: 10px;
  border-bottom: 1px solid var(--color-border-light);
}

.tabs button {
  padding: 10px 15px;
  color: var(--color-text-tertiary);
  font-weight: 600;
  border-bottom: 2px solid transparent;
}

.tabs button.active {
  color: var(--color-primary);
  border-color: var(--color-primary);
}

.ai-content {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 0 28px;
  scrollbar-width: none;
}

.overview-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 260px;
  gap: 24px;
}

.overview-main h2 {
  margin: 0 0 14px;
  font-size: 18px;
}

.overview-section + .overview-section {
  margin-top: 20px;
}

.overview-section > h3 {
  margin: 0 0 10px;
  font-size: 15px;
}

.summary {
  margin: 0;
  line-height: 1.8;
  color: var(--color-text-secondary);
}

.worldview-groups,
.worldview-group,
.list-panel,
.relation-grid,
.location-tree {
  display: grid;
  gap: 12px;
}

.worldview-group {
  gap: 10px;
}

.group-items {
  display: grid;
  gap: 10px;
}

.group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 2px;
}

.group-toggle {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--color-text);
  font-weight: 700;
  text-align: left;
}

.group-toggle span {
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1;
}

.group-head h3 {
  margin: 0;
  font-size: 14px;
}

.group-head span,
.result-count {
  color: var(--color-text-tertiary);
  font-size: 12px;
  font-weight: 600;
}

.note-item,
.list-item,
.relation-item,
.location-item,
.metric {
  border: 1px solid var(--color-border-light);
  border-radius: 8px;
  padding: 14px;
  background: var(--color-bg-elevated);
}

.item-title,
.relation-head {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-content: space-between;
}

.item-title h3 {
  margin: 0;
  font-size: 15px;
}

.item-title h4 {
  margin: 0;
  font-size: 14px;
}

.item-title span,
.relation-head span {
  font-size: 12px;
  color: var(--color-primary);
}

.note-item p,
.list-item p,
.relation-item p,
.location-item p {
  margin: 8px 0 0;
  line-height: 1.7;
  color: var(--color-text-secondary);
}

.overview-side {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-content: start;
  gap: 12px;
}

.metric {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.metric span,
.meta-line {
  color: var(--color-text-tertiary);
  font-size: 12px;
}

.metric strong {
  font-size: 28px;
}

.meta-line {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 10px;
}

.panel-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  position: sticky;
  top: -14px;
  z-index: 2;
  padding: 2px 0 10px;
  background: var(--color-bg);
}

.search-field {
  min-width: 260px;
  max-width: 420px;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 0 12px;
  border: 1px solid var(--color-border-light);
  border-radius: 8px;
  background: var(--color-bg-elevated);
  color: var(--color-text-tertiary);
}

.search-field svg {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}

.search-field input {
  min-width: 0;
  flex: 1;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--color-text);
  font-size: 14px;
}

.relation-grid {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.map-panel {
  display: grid;
  gap: 12px;
}

.map-toolbar {
  justify-content: space-between;
  min-height: 42px;
  padding: 0 2px;
}

.map-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.map-title h2 {
  margin: 0;
  font-size: 18px;
  white-space: nowrap;
}

.map-title p {
  margin: 0;
  white-space: nowrap;
}

.map-frame {
  min-height: min(58vh, 640px);
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--color-border-light);
  background: #1f2522;
  display: flex;
  align-items: center;
  justify-content: center;
}

.map-frame img {
  width: 100%;
  height: 100%;
  max-height: 620px;
  object-fit: contain;
  display: block;
}

.location-tree {
  gap: 10px;
}

.tree-location {
  margin-left: var(--depth-offset);
  position: relative;
}

.tree-location::before {
  content: "";
  position: absolute;
  left: -12px;
  top: -10px;
  bottom: -10px;
  width: 1px;
  background: var(--color-border-light);
  opacity: 0.55;
}

.tree-location[style*="--depth-offset: 0px"]::before {
  display: none;
}

.location-title-wrap {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.location-toggle {
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-text-secondary);
  font-weight: 700;
  line-height: 1;
}

.location-toggle.ghost {
  border-color: transparent;
  background: transparent;
}

.graph-fallback {
  width: 100%;
  min-height: 500px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 280px;
  background: var(--color-bg-elevated);
}

.graph-canvas {
  min-height: 500px;
  display: flex;
  align-items: stretch;
  position: relative;
  background:
    linear-gradient(rgba(70, 134, 121, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(70, 134, 121, 0.045) 1px, transparent 1px),
    radial-gradient(circle at 50% 50%, rgba(212, 129, 42, 0.07), transparent 38%),
    var(--color-bg-elevated);
  background-size: 28px 28px, 28px 28px, 100% 100%, auto;
}

.graph-legend {
  position: absolute;
  top: 14px;
  left: 18px;
  z-index: 1;
  display: inline-flex;
  gap: 8px;
  padding: 6px;
  border: 1px solid var(--color-border-light);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.76);
  backdrop-filter: blur(10px);
}

.graph-legend span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 0 10px;
  border-radius: 999px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 700;
}

.graph-legend span::before {
  content: "";
  width: 8px;
  height: 8px;
  border-radius: 999px;
}

.legend-location::before {
  background: #468679;
}

.legend-character::before {
  background: var(--color-primary);
}

.graph-canvas svg {
  width: 100%;
  height: auto;
  min-height: 500px;
}

.graph-link path {
  fill: none;
  stroke: rgba(52, 61, 56, 0.18);
  stroke-width: 2;
  marker-end: url(#graph-arrow);
  transition: opacity var(--duration-fast), stroke var(--duration-fast), stroke-width var(--duration-fast);
}

.graph-link.located path {
  stroke-dasharray: 5 8;
}

.graph-link.highlighted path {
  stroke: rgba(212, 129, 42, 0.72);
  stroke-width: 3;
}

.graph-link.dimmed {
  opacity: 0.18;
}

.graph-link marker path,
marker#graph-arrow path {
  fill: rgba(52, 61, 56, 0.35);
}

.graph-link text {
  fill: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 700;
  text-anchor: middle;
}

.graph-link-label rect {
  fill: rgba(255, 255, 255, 0.88);
  stroke: var(--color-border-light);
}

.graph-node {
  cursor: pointer;
  transition: opacity var(--duration-fast);
}

.graph-node.dimmed {
  opacity: 0.28;
}

.graph-node-card {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 13px;
  border: 2px solid rgba(212, 129, 42, 0.62);
  border-radius: 999px;
  background: rgba(255, 247, 238, 0.94);
  color: var(--color-text);
  box-shadow: 0 10px 24px rgba(140, 120, 90, 0.1);
  overflow: hidden;
  transition:
    border-color var(--duration-fast),
    background var(--duration-fast),
    color var(--duration-fast),
    box-shadow var(--duration-fast),
    transform var(--duration-fast);
}

.graph-node-card strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 1.2;
}

.node-dot {
  flex: 0 0 auto;
  width: 9px;
  height: 9px;
  border-radius: 999px;
  background: var(--color-primary);
}

.graph-node.location .graph-node-card {
  border-color: rgba(70, 134, 121, 0.72);
  background: rgba(235, 247, 244, 0.94);
}

.graph-node.location .node-dot {
  background: #468679;
}

.graph-node.connected .graph-node-card {
  box-shadow:
    0 10px 24px rgba(140, 120, 90, 0.12),
    0 0 0 4px rgba(212, 129, 42, 0.08);
}

.graph-node.active .graph-node-card {
  transform: translateY(-1px);
  border-color: var(--color-primary);
  background: var(--color-primary);
  color: #fff;
  box-shadow:
    0 14px 30px rgba(212, 129, 42, 0.24),
    0 0 0 5px rgba(212, 129, 42, 0.14);
}

.graph-node.active .node-dot {
  background: rgba(255, 255, 255, 0.86);
}

.graph-detail {
  border-left: 1px solid var(--color-border-light);
  padding: 18px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 14px;
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.7), rgba(255, 255, 255, 0)),
    var(--color-bg);
}

.graph-detail-head {
  display: grid;
  gap: 6px;
}

.graph-detail span,
.graph-detail small {
  color: var(--color-text-tertiary);
  font-size: 12px;
}

.graph-detail strong {
  font-size: 18px;
  line-height: 1.35;
}

.graph-detail p {
  margin: 0;
  line-height: 1.7;
  color: var(--color-text-secondary);
}

.graph-connection-list {
  display: grid;
  gap: 8px;
}

.graph-connection-list > span {
  color: var(--color-text-tertiary);
  font-size: 12px;
}

.graph-connection-list button {
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 10px;
  border: 1px solid var(--color-border-light);
  border-radius: 8px;
  background: var(--color-bg-elevated);
  text-align: left;
  transition: border-color var(--duration-fast), background var(--duration-fast);
}

.graph-connection-list button:hover {
  border-color: var(--color-primary-border);
  background: var(--color-primary-bg);
}

.graph-connection-list button strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.graph-connection-list button small {
  flex: 0 0 auto;
}

.map-empty,
.empty-state {
  color: var(--color-text-tertiary);
  padding: 48px;
  text-align: center;
}

.ledger-panel {
  display: grid;
  gap: 14px;
}

.ledger-hero {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
  padding: 16px;
}

.ledger-hero .settings-hint {
  max-width: 720px;
}

.ledger-progress {
  display: grid;
  gap: 4px;
  min-width: 220px;
  padding: 12px 14px;
  border: 1px solid var(--color-border-light);
  border-radius: 10px;
  background: var(--color-bg-sunken);
}

.ledger-progress span,
.ledger-progress small {
  color: var(--color-text-tertiary);
  font-size: 12px;
}

.ledger-progress strong {
  color: var(--color-text);
  font-size: 15px;
}

.ledger-sync-warning {
  padding: 10px 12px;
  border: 1px solid rgba(209, 75, 75, 0.3);
  border-radius: 8px;
  background: rgba(209, 75, 75, 0.1);
  color: var(--color-danger, #d14b4b);
  font-size: 13px;
}

.ledger-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.ledger-card {
  display: grid;
  gap: 4px;
  padding: 14px 16px;
  border: 1px solid var(--color-border-light);
  border-radius: 10px;
  background: var(--color-bg-elevated);
  box-shadow: var(--shadow-xs);
}

.ledger-card span,
.ledger-card small {
  color: var(--color-text-tertiary);
  font-size: 12px;
}

.ledger-card strong {
  color: var(--color-text);
  font-size: 24px;
  line-height: 1.15;
}

.ledger-card.warning {
  border-color: rgba(209, 75, 75, 0.3);
  background: rgba(209, 75, 75, 0.06);
}

.ledger-section {
  padding: 16px;
}

.ledger-rows {
  display: grid;
  gap: 8px;
}

.ledger-row {
  display: grid;
  grid-template-columns: 82px minmax(0, 1fr) auto;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--color-border-light);
  border-radius: 8px;
  background: var(--color-bg-sunken);
}

.ledger-index {
  color: var(--color-text-tertiary);
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.ledger-row-main {
  min-width: 0;
}

.ledger-row-main strong {
  display: block;
  overflow: hidden;
  color: var(--color-text);
  font-size: 14px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ledger-row-main p {
  margin: 3px 0 0;
  overflow-wrap: anywhere;
  color: var(--color-text-secondary);
  font-size: 12px;
  line-height: 1.5;
}

.ledger-badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 700;
  white-space: nowrap;
}

.ledger-badge.ledger-success {
  background: rgba(54, 148, 87, 0.14);
  color: #2f8556;
}

.ledger-badge.ledger-skipped {
  background: rgba(74, 124, 191, 0.14);
  color: #3f6fa8;
}

.ledger-badge.ledger-failed,
.ledger-badge.ledger-pending {
  background: rgba(209, 75, 75, 0.14);
  color: var(--color-danger, #d14b4b);
}

.ledger-badge.ledger-legacy,
.ledger-badge.ledger-unread {
  color: var(--color-text-tertiary);
}

.settings-panel {
  display: grid;
  gap: 14px;
}

.source-card {
  padding: 16px;
}

.source-options {
  display: inline-flex;
  gap: 8px;
  padding: 4px;
  border-radius: 8px;
  background: var(--color-bg-sunken);
}

.source-option {
  min-height: 32px;
  padding: 0 12px;
  border-radius: 7px;
  color: var(--color-text-secondary);
  font-weight: 700;
}

.source-option.active {
  background: var(--color-bg-elevated);
  color: var(--color-primary);
  box-shadow: var(--shadow-xs);
}

.source-option:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.server-status {
  color: var(--color-text-tertiary);
  font-size: 12px;
  font-weight: 700;
}

.server-status.active {
  color: var(--color-primary);
}

.settings-hint {
  margin: 10px 0 0;
  color: var(--color-text-tertiary);
  font-size: 12px;
  line-height: 1.6;
}

.admin-model-panel {
  display: grid;
  gap: 14px;
  margin-top: 4px;
  padding-top: 14px;
  border-top: 1px solid var(--color-border-light);
}

.admin-model-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.admin-model-head h2 {
  margin: 0;
  font-size: 16px;
}

.settings-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.settings-card,
.settings-footer {
  border: 1px solid var(--color-border-light);
  border-radius: 8px;
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.72), rgba(255, 255, 255, 0)),
    var(--color-bg-elevated);
  box-shadow: var(--shadow-xs);
}

.settings-card {
  padding: 16px;
}

.settings-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.settings-card h2 {
  margin: 0;
  font-size: 15px;
  letter-spacing: 0;
}

.settings-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.field {
  display: grid;
  gap: 7px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 600;
}

.field.span-2 {
  grid-column: 1 / -1;
}

.settings-grid input,
.settings-grid select {
  min-height: 40px;
  border-radius: 8px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-elevated);
  color: var(--color-text);
  padding: 0 11px;
  outline: none;
}

.settings-grid input:focus,
.settings-grid select:focus {
  border-color: var(--color-primary-border);
  box-shadow: 0 0 0 3px rgba(212, 129, 42, 0.1);
}

.settings-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
}

.switch-line {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--color-text-secondary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.switch-line.compact {
  font-size: 12px;
}

.switch-line input {
  display: none;
}

.switch-ui {
  width: 36px;
  height: 20px;
  border-radius: 999px;
  background: var(--color-bg-sunken);
  border: 1px solid var(--color-border);
  position: relative;
  transition: background var(--duration-fast), border-color var(--duration-fast);
}

.switch-ui::after {
  content: "";
  position: absolute;
  width: 14px;
  height: 14px;
  left: 2px;
  top: 2px;
  border-radius: 50%;
  background: var(--color-bg-elevated);
  box-shadow: var(--shadow-xs);
  transition: transform var(--duration-fast);
}

.switch-line input:checked + .switch-ui {
  background: var(--color-primary);
  border-color: var(--color-primary);
}

.switch-line input:checked + .switch-ui::after {
  transform: translateX(16px);
}

.settings-actions {
  justify-content: flex-end;
}

.ledger-section-toggle {
  width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.ledger-section-toggle.is-collapsed {
  margin-bottom: 0;
}

.ledger-section-toggle h2 {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ledger-head-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.fold-caret {
  width: 7px;
  height: 7px;
  border-right: 2px solid var(--color-text-tertiary);
  border-bottom: 2px solid var(--color-text-tertiary);
  transform: rotate(-45deg);
  transition: transform var(--duration-fast);
}

.fold-caret.open {
  transform: rotate(45deg) translate(-1px, -1px);
}

.ledger-toggle-text {
  color: var(--color-primary);
  font-size: 12px;
  font-weight: 600;
}

.ledger-more-btn {
  display: block;
  width: 100%;
  margin-top: 10px;
  padding: 8px 12px;
  border: 1px dashed var(--color-border);
  border-radius: 8px;
  background: transparent;
  color: var(--color-primary);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.ledger-more-btn:hover {
  border-color: var(--color-primary-border);
  background: rgba(201, 127, 58, 0.06);
}

.mobile-compact-bar {
  display: none;
}

@media (max-width: 768px) {
  .ai-shell {
    padding: 10px 12px 12px;
  }

  .header-fold {
    max-height: 620px;
    overflow: hidden;
    transition: max-height 0.25s ease, opacity 0.2s ease;
  }

  .header-fold.collapsed {
    max-height: 0;
    opacity: 0;
    pointer-events: none;
  }

  .mobile-compact-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 36px;
    margin-top: 6px;
    padding: 4px 10px;
    border: 1px solid var(--color-border-light);
    border-radius: 8px;
    background: var(--color-bg-elevated);
    color: var(--color-text);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }

  .compact-dot {
    width: 7px;
    height: 7px;
    flex: 0 0 auto;
    border-radius: 50%;
    background: var(--color-text-tertiary);
  }

  .compact-dot.active {
    background: #3f915f;
  }

  .compact-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .compact-state {
    flex: 0 0 auto;
    color: var(--color-text-tertiary);
  }

  .compact-expand {
    flex: 0 0 auto;
    color: var(--color-primary);
    font-weight: 600;
  }

  .ai-header {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    padding-bottom: 10px;
  }

  .title-row {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }

  .back-btn {
    min-height: 32px;
    padding: 0 8px;
    gap: 4px;
    font-size: 13px;
  }

  .ai-header h1 {
    flex: 1;
    font-size: 18px;
  }

  .ai-header p,
  .map-toolbar p {
    margin-top: 2px;
    font-size: 12px;
  }

  .header-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .enable-switch {
    box-sizing: border-box;
    min-height: 36px;
    padding: 0 10px;
    border: 1px solid var(--color-border);
    border-radius: 8px;
    background: var(--color-bg-elevated);
    font-size: 12px;
  }

  .header-actions .follow-btn {
    min-height: 36px;
    padding: 0 8px;
    font-size: 13px;
    white-space: nowrap;
  }

  .header-actions .primary-btn {
    grid-column: 1 / -1;
    min-height: 38px;
    padding: 0 10px;
    font-size: 13px;
    white-space: nowrap;
  }

  .status-strip {
    max-height: 150px;
    margin-top: 8px;
    padding: 8px 10px;
    font-size: 12px;
  }

  .status-main {
    flex-direction: column;
    gap: 2px;
  }

  .status-main strong {
    font-size: 12px;
  }

  .status-main p {
    line-height: 1.45;
  }

  .tabs {
    gap: 2px;
    margin-top: 6px;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
  }

  .tabs::-webkit-scrollbar {
    display: none;
    width: 0;
    height: 0;
  }

  .tabs button {
    flex: 1 1 auto;
    padding: 9px 6px;
    font-size: 13px;
    text-align: center;
    white-space: nowrap;
  }

  .ai-content {
    padding: 10px 0 48px;
  }

  .overview-grid,
  .relation-grid,
  .settings-cards,
  .graph-fallback {
    grid-template-columns: minmax(0, 1fr);
  }

  .overview-grid {
    gap: 12px;
  }

  .overview-main > h2 {
    display: none;
  }

  .overview-side {
    order: -1;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
  }

  .metric {
    gap: 2px;
    padding: 8px 4px;
    align-items: center;
    text-align: center;
  }

  .metric span {
    font-size: 11px;
  }

  .metric strong {
    font-size: 18px;
  }

  .overview-section {
    margin-top: 12px;
  }

  .settings-card,
  .ledger-card,
  .list-item,
  .relation-item,
  .location-item {
    padding: 12px;
  }

  .item-title,
  .relation-head {
    flex-wrap: wrap;
    gap: 4px 8px;
  }

  .item-title h3,
  .item-title h4,
  .relation-head strong {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .note-item p,
  .list-item p,
  .relation-item p,
  .location-item p,
  .summary {
    font-size: 14px;
    line-height: 1.65;
    overflow-wrap: anywhere;
  }

  .panel-toolbar {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }

  .search-field {
    min-width: 0;
    max-width: none;
  }

  .search-field input {
    font-size: 16px;
  }

  .map-toolbar {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .map-toolbar .secondary-btn {
    flex: 0 0 auto;
    min-height: 34px;
    padding: 0 10px;
    font-size: 13px;
  }

  .map-frame {
    display: block;
    height: auto;
    min-height: 0;
    max-height: none;
    overflow: hidden;
  }

  .map-frame img {
    height: auto;
    max-height: 60vh;
  }

  .graph-fallback {
    width: 100%;
  }

  .graph-canvas {
    display: block;
    height: 360px;
    min-height: 360px;
    max-height: 360px;
    overflow: auto;
    -webkit-overflow-scrolling: touch;
  }

  .graph-canvas svg {
    display: block;
    width: 640px;
    max-width: none;
    height: auto;
    min-height: 0;
  }

  .graph-detail {
    justify-content: flex-start;
    gap: 10px;
    min-width: 0;
    max-width: 100%;
    padding: 12px;
    border-left: 0;
    border-top: 1px solid var(--color-border-light);
  }

  .graph-connection-list {
    max-height: 220px;
    overflow-y: auto;
  }

  .graph-connection-list button small {
    flex: 0 1 auto;
    text-align: right;
    overflow-wrap: anywhere;
  }

  .graph-detail p {
    overflow-wrap: anywhere;
  }

  .graph-detail small {
    display: block;
    overflow-wrap: anywhere;
  }

  .location-tree {
    grid-template-columns: minmax(0, 1fr);
    min-height: 0;
  }

  .tree-location {
    margin-left: min(var(--depth-offset, 0px), 36px);
  }

  .ledger-hero {
    flex-direction: column;
    gap: 12px;
  }

  .ledger-progress {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
  }

  .ledger-cards {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .ledger-card {
    gap: 2px;
    padding: 10px 12px;
  }

  .ledger-card strong {
    font-size: 20px;
  }

  .ledger-card small {
    font-size: 11px;
    line-height: 1.35;
  }

  .ledger-row {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      'main badge'
      'index index';
    align-items: start;
    gap: 6px 8px;
    padding: 10px;
  }

  .ledger-index {
    grid-area: index;
  }

  .ledger-row-main {
    grid-area: main;
  }

  .ledger-row-main strong {
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .ledger-badge {
    grid-area: badge;
    white-space: nowrap;
  }

  .settings-card-head {
    flex-wrap: wrap;
    gap: 6px 10px;
    margin-bottom: 10px;
  }

  .ledger-section-toggle {
    width: 100%;
    align-items: flex-start;
  }

  .ledger-section-toggle.is-collapsed {
    margin-bottom: 0;
  }

  .ledger-head-right {
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 4px 8px;
  }

  .settings-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .settings-grid input,
  .settings-grid select {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    font-size: 16px;
  }

  .source-options {
    display: flex;
    width: 100%;
    box-sizing: border-box;
  }

  .source-option {
    flex: 1;
    padding: 0 8px;
    white-space: nowrap;
  }

  .settings-actions {
    flex-wrap: wrap;
    justify-content: stretch;
    gap: 8px;
  }

  .settings-actions button {
    flex: 1 1 120px;
    min-height: 40px;
  }

  .admin-model-head {
    flex-wrap: wrap;
    gap: 8px;
  }

  .admin-model-head .primary-btn {
    width: 100%;
  }
}

@media (max-width: 380px) {
  .tabs button {
    padding: 9px 4px;
    font-size: 12px;
  }

  .header-actions .primary-btn,
  .header-actions .follow-btn {
    font-size: 12px;
  }
}
</style>
