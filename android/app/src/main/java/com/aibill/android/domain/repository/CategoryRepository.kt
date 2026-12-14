package com.aibill.android.domain.repository

import com.aibill.android.domain.model.Category
import com.aibill.android.domain.model.Result
import kotlinx.coroutines.flow.Flow

interface CategoryRepository {
    fun observeCategories(type: String? = null): Flow<List<Category>>
    suspend fun syncCategories(): Result<Unit>
    /** PR #61：存在过 UI 层直接调 categoryApi 绕过 Repository 的情况，统一收口到这里 */
    suspend fun getCategoriesOnce(): Result<List<Category>>

    /**
     * 按 id 取本地已同步的分类名（**只查库，不触发网络**）。
     *
     * 供 `RecordIntake` 拼「已自动入账」回执用：分类名只影响通知文案，
     * 绝不能因此多打一次接口或阻塞入账。
     *
     * @return null = 本地分类表没有这一行（未同步 / 分类已被删）
     */
    suspend fun getCategoryName(id: Int): String?
    /** PR #61：CategoryManageViewModel CRUD 下沉 */
    suspend fun createCategory(name: String, type: String, icon: String, sortOrder: Int): Result<Unit>
    suspend fun updateCategory(id: Int, name: String, icon: String, sortOrder: Int): Result<Unit>
    suspend fun deleteCategory(id: Int): Result<Unit>
}
