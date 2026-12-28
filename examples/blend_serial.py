import tilelang.ascend.language as T


def row_blend(rounds=4, width=128):
    @T.prim_func
    def blend(A: T.Tensor((rounds, width), "float32"),
              B: T.Tensor((rounds, width), "float32"),
              C: T.Tensor((rounds, width), "float32")):
        with T.Kernel(1) as block:
            x = T.alloc_shared((width,), "float32")
            y = T.alloc_shared((width,), "float32")
            result = T.alloc_shared((width,), "float32")
            for row in T.Serial(rounds):
                T.copy(A[row, :], x)
                T.copy(B[row, :], y)
                with T.SimtVF(threads=128):
                    for j in T.Parallel(width):
                        result[j] = x[j] + y[j] * 2
                T.copy(result, C[row, :])

    return blend
