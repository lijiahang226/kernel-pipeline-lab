import tilelang.ascend.language as T


def reorder(rows=3):
    @T.prim_func
    def swap_halves(X: T.Tensor((rows, 128), "float32"),
                    Y: T.Tensor((rows, 128), "float32")):
        with T.Kernel(1) as block:
            page = T.alloc_shared((128,), "float32")
            for r in T.Serial(rows):
                T.copy(X[r, :64], page[64:])
                T.copy(X[r, 64:], page[:64])
                T.copy(page, Y[r, :])

    return swap_halves
